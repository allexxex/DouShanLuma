"""Run the unmodified AstrBot pipeline with one private-text platform and a loopback model."""
import asyncio
import json
import os
import re
import secrets
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import ClientSession, web
from local_tls import start_tls


async def main():
    root = Path(os.environ["ASTRBOT_ROOT"])
    (root / "data").mkdir(parents=True, exist_ok=True)
    os.chdir(root)
    model_url = os.environ["DSL_MODEL_URL"].rstrip("/")
    assert urlsplit(model_url).hostname in {"127.0.0.1", "localhost", "::1"}
    evidence = []
    markers = ("青竹", "白鹭", "山茶", "云杉", "玉兰", "星河")
    gates = {}
    soak = os.environ.get("DSL_SOAK_TEST_MODEL") == "1"
    if soak or os.environ.get("DSL_HOLD_TEST_RESPONSES") == "1":
        # Only the isolated, synthetic Windows suite may delay the local model relay.
        if (root.parent / "synthetic-window.flag").read_text(encoding="utf-8") != "synthetic only":
            raise ValueError("Expected a synthetic test window")
        markers += ("冬青", "清泉", "海棠", "松柏", "枫叶", "晨曦", "桂花", "流萤", "秋月")
        if not soak:
            gates = {"青竹": "hide", "流萤": "minimize"}

    tls_server = await start_tls(root, int(os.environ["DSL_TLS_PORT"]), int(os.environ["DSL_ASTRBOT_PORT"]), soak=soak)

    async def hold(gate):
        (root / f"{gate}.ready").touch(exist_ok=False)
        for _ in range(1200):
            if (root / f"{gate}.continue").is_file():
                return
            await asyncio.sleep(0.05)
        raise TimeoutError(f"Test relay did not resume: {gate}")

    async def completion(request):
        payload = await request.json()
        async with ClientSession() as client:
            async with client.post(model_url + "/chat/completions", json=payload) as upstream:
                data = await upstream.read()
                if upstream.status == 200 and not payload.get("stream"):
                    obj = json.loads(data)
                    user_turns = [str(turn["content"]) for turn in payload["messages"] if turn.get("role") == "user"]
                    marker = next((word for word in markers if user_turns and word in user_turns[-1]), None)
                    evidence.append({
                        "content": obj["choices"][0]["message"]["content"],
                        "tokens": obj["usage"]["completion_tokens"],
                        "model": obj["model"],
                        "marker": marker,
                        "history_markers": [m for m in markers if any(m in u for u in user_turns)],
                    })
                    if soak:
                        number = re.search(re.escape(marker) + r"(\d{5,6})", user_turns[-1]) if marker else None
                        evidence[-1]["inputNumber"] = int(number.group(1)) if number else None
                    (root / "model-evidence.json").write_text(json.dumps(evidence, ensure_ascii=False), encoding="utf-8")
                    if marker in gates:
                        await hold(gates[marker])
                return web.Response(body=data, status=upstream.status, content_type=upstream.content_type)

    relay = web.Application()
    relay.router.add_post("/v1/chat/completions", completion)
    runner = web.AppRunner(relay)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    relay_port = runner.addresses[0][1]
    cfg = {
        "config_version": 5, "disable_metrics": True,
        "dashboard": {"enable": False, "host": "127.0.0.1"},
        "platform": [{"type": "aiocqhttp", "id": "fixture", "enable": True,
                      "ws_reverse_host": "127.0.0.1", "ws_reverse_port": int(os.environ["DSL_ASTRBOT_PORT"]),
                      "ws_reverse_token": os.environ["DSL_TEST_TOKEN"]}],
        "platform_settings": {"enable_id_white_list": False, "friend_message_needs_wake_prefix": False,
                              "segmented_reply": {"enable": False}, "reply_with_quote": False},
        "provider_sources": [{"id": "local", "type": "openai_chat_completion", "provider": "lm_studio",
                              "provider_type": "chat_completion", "enable": True, "key": ["fixture"],
                              "api_base": f"http://127.0.0.1:{relay_port}/v1"}],
        "provider": [{"id": "local/dsl-test", "provider_source_id": "local", "enable": True,
                      "model": "dsl-test", "modalities": ["text"], "custom_extra_body": {"max_tokens": 64, "temperature": 0}}],
        "agent_runner": {"runner_type": "local", "config": {"model": {"provider_id": "local/dsl-test"}}},
        "provider_settings": {"streaming_response": False, "datetime_system_prompt": False,
                              "prompt_prefix": "请用一句中文简短回答。有人打招呼时回答“你好，有什么可以帮你？”。用户说：{{prompt}}"},
    }
    if soak:
        # Limit the temporary model's conversational context to fit the local GGUF.
        cfg["agent_runner"]["config"]["compression"] = {"max_turns": 6, "trim_turns": 2}
    if gates or soak:
        # Avoid the generic greeting used by the baseline suite. The burst test
        # requires each model output to identify the request that produced it.
        cfg["provider_settings"]["prompt_prefix"] = "请只输出下列词语，不要解释，不要加标点。{{prompt}}"
    (root / "data" / "cmd_config.json").write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
    os.environ["ASTRBOT_DASHBOARD_INITIAL_PASSWORD"] = secrets.token_urlsafe(28)
    from astrbot.core import LogBroker, db_helper
    from astrbot.core.core_lifecycle import AstrBotCoreLifecycle

    lifecycle = AstrBotCoreLifecycle(LogBroker(), db_helper)
    await lifecycle.initialize()
    async with tls_server:
        await lifecycle.start()


if __name__ == "__main__":
    asyncio.run(main())
