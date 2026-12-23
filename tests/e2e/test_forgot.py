"""v1.5: שכחתי סיסמה – באתר התקציב (מייל, וברירת מחדל דרך המנהל)."""
import json
import os
import re
import socket
import subprocess
import time
import urllib.request
from pathlib import Path

import pytest
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[2]
SHOTS = ROOT / "tests" / ".artifacts" / "screens"
ADMIN = ("admin@test.local", "AdminPass123")
expect.set_options(timeout=5000)


def _server(extra_env=None):
    with socket.socket() as so:
        so.bind(("127.0.0.1", 0)); port = so.getsockname()[1]
    proc = subprocess.Popen(["node", str(ROOT / "tests/support/server.mjs"), str(port)], cwd=ROOT,
                            env={**os.environ, **(extra_env or {})}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close(); break
        except OSError:
            time.sleep(0.1)
    url = f"http://127.0.0.1:{port}"
    req = urllib.request.Request(url + "/api/setup", data=json.dumps({"name": "מנהל בדיקות", "email": ADMIN[0], "password": ADMIN[1]}).encode(),
                                 headers={"content-type": "application/json"}, method="POST")
    urllib.request.urlopen(req).read()
    # setup stays open until the first admin logs in once
    req = urllib.request.Request(url + "/api/login", data=json.dumps({"email": ADMIN[0], "password": ADMIN[1]}).encode(),
                                 headers={"content-type": "application/json"}, method="POST")
    urllib.request.urlopen(req).read()
    return proc, url


@pytest.fixture(scope="module")
def base_url():
    proc, url = _server(); yield url; proc.terminate(); proc.wait(timeout=5)


@pytest.fixture(scope="module")
def nomail_url():
    proc, url = _server({"NO_MAIL": "1"}); yield url; proc.terminate(); proc.wait(timeout=5)


@pytest.fixture(scope="session")
def browser():
    with sync_playwright() as p:
        b = p.chromium.launch(); yield b; b.close()


def _page(browser, request, **kw):
    ctx = browser.new_context(locale="he-IL", **kw)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    request.addfinalizer(ctx.close)
    return page, errors


@pytest.fixture
def page(browser, request):
    p, errors = _page(browser, request, viewport={"width": 1440, "height": 900})
    yield p
    assert not errors, f"JavaScript errors on page: {errors}"


@pytest.fixture
def mobile_page(browser, request):
    p, errors = _page(browser, request, viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, device_scale_factor=2)
    yield p
    assert not errors, f"JavaScript errors on page: {errors}"


def shot(page, name):
    SHOTS.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(SHOTS / f"{name}.png"))


def login(page, url, email=ADMIN[0], pw=ADMIN[1]):
    page.goto(url + "/")
    page.fill("#u", email); page.fill("#p", pw)
    page.click("#authForm button[type=submit]")


def outbox(url):
    with urllib.request.urlopen(url + "/__test/outbox") as r:
        return json.loads(r.read())


def test_full_reset_flow_from_email_link(page, base_url):
    page.goto(base_url + "/")
    expect(page.locator("#forgotLink")).to_have_text("שכחתי סיסמה")
    page.fill("#u", ADMIN[0])
    page.click("#forgotLink")
    expect(page.locator("#fgEmail")).to_have_value(ADMIN[0])
    page.click("#authForm button[type=submit]")
    expect(page.locator("#fgOk")).to_contain_text("נשלח אליו עכשיו קישור")
    shot(page, "budget-forgot-sent")
    mails = outbox(base_url)
    assert len(mails) == 1
    link = re.search(r'href="([^"]+#reset=[\w-]+)"', mails[0]["html"]).group(1)
    assert link.startswith(base_url + "/#reset=")

    page.goto(link)
    expect(page.locator("#authForm h1")).to_have_text("בחירת סיסמה חדשה")
    assert "#reset" not in page.url
    page.fill("#rsNew", "BrandNew123"); page.fill("#rsAgain", "BrandNew123")
    shot(page, "budget-reset-form")
    page.click("#authForm button[type=submit]")
    expect(page.locator("#loginOk")).to_contain_text("הסיסמה עודכנה")
    expect(page.locator("#u")).to_have_value(ADMIN[0])

    login(page, base_url, ADMIN[0], "BrandNew123")
    expect(page.locator("#forgotLink")).to_have_count(0)  # logged in, app shown
    page.wait_for_selector("header.top")

    # link already used; arrives in a tab where the app is open
    page.goto(link)
    page.fill("#rsNew", "Another1234"); page.fill("#rsAgain", "Another1234")
    page.click("#authForm button[type=submit]")
    expect(page.locator("#err")).to_contain_text("אינו תקף")


def test_default_without_mail_service_goes_to_admin(page, nomail_url):
    page.goto(nomail_url + "/")
    page.click("#forgotLink")
    page.fill("#fgEmail", ADMIN[0])
    page.click("#authForm button[type=submit]")
    expect(page.locator("#fgOk")).to_contain_text("הבקשה הועברה למנהל המערכת")
    shot(page, "budget-forgot-admin")
    page.click("#fgBack")
    login(page, nomail_url)
    page.wait_for_selector("header.top")
    expect(page.locator(".req-dot").first).to_have_text("1")
    page.locator("[data-act=users].active, nav [data-act=users], .tabs [data-act=users]").first.click()
    expect(page.locator(".req-tag")).to_contain_text("ביקש איפוס סיסמה")
    shot(page, "budget-forgot-admin-users")


def test_forgot_on_mobile(mobile_page, base_url):
    mobile_page.goto(base_url + "/")
    mobile_page.click("#forgotLink")
    expect(mobile_page.locator("#authForm button[type=submit]")).to_be_in_viewport()
    shot(mobile_page, "budget-forgot-mobile")
