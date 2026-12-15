"""Probe whether the connection's PAT is accepted by the AI Gateway and the SQL API.

Sends a deliberately invalid SDP to the voice gateway: 400 means auth passed,
401/403 means the token was refused. Never prints the token.
"""
import json
import pathlib
import tomllib
import urllib.error
import urllib.request

import os

CONNECTION = os.environ.get("SNOWFLAKE_CONNECTION", "hcls_demo")
HOST = os.environ.get("SNOWFLAKE_ACCOUNT_URL", "https://sfsenorthamerica-hcls-demo.snowflakecomputing.com")


def load_token() -> str:
    for path in (
        pathlib.Path.home() / ".snowflake/connections.toml",
        pathlib.Path.home() / ".snowflake/config.toml",
        pathlib.Path.home() / "Library/Application Support/snowflake/connections.toml",
        pathlib.Path.home() / "Library/Application Support/snowflake/config.toml",
    ):
        if not path.exists():
            continue
        data = tomllib.loads(path.read_text())
        cfg = data.get(CONNECTION) or data.get("connections", {}).get(CONNECTION)
        if cfg and (cfg.get("token") or cfg.get("password")):
            return cfg.get("token") or cfg.get("password")
    raise SystemExit(f"No token found for connection {CONNECTION}")


def call(token: str, path: str, body: dict) -> tuple:
    req = urllib.request.Request(
        HOST + path,
        data=json.dumps(body).encode(),
        method="POST",
        headers={
            "Authorization": "Bearer " + token,
            "X-Snowflake-Authorization-Token-Type": "PROGRAMMATIC_ACCESS_TOKEN",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, resp.read()[:300].decode()
    except urllib.error.HTTPError as err:
        return err.code, err.read()[:300].decode()
    except Exception as err:  # network errors
        return "ERR", str(err)[:300]


def main() -> None:
    token = load_token()
    print(
        "gateway:",
        call(
            token,
            "/api/v2/aigateways/snowflake/v1/live/sessions",
            {
                "session": {"model": "openai-gpt-live-1", "delegation": {"type": "client"}},
                "transport": {"type": "webrtc", "sdp": "v=0\r\n"},
            },
        ),
    )
    print("sqlapi:", call(token, "/api/v2/statements", {"statement": "SELECT CURRENT_USER(), CURRENT_ROLE()", "timeout": 20}))
    # Control: a text model through the same gateway, to tell a gateway problem from a model-enablement one.
    print(
        "gateway_text_model:",
        call(
            token,
            "/api/v2/aigateways/snowflake/v1/chat/completions",
            {"model": "openai-gpt-5", "max_completion_tokens": 16, "messages": [{"role": "user", "content": "Say ok"}]},
        ),
    )


if __name__ == "__main__":
    main()
