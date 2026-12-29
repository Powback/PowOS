"""Run: uv run --with fastapi --with uvicorn --with httpx python hosts/gpu-195/voice-llm-gateway/test_gateway.py

The gateway against a fake vLLM: however a request ends, the active count returns to 0 and voice goes to sleep.
"""
import asyncio
import json
import os
import tempfile
from pathlib import Path

import httpx
import uvicorn
from fastapi import FastAPI
from fastapi.responses import JSONResponse, StreamingResponse

FAKE, GATEWAY = 18471, 18472
tmp = Path(tempfile.mkdtemp())
(tmp / "lock").touch()
os.environ.update(VOICE_LLM_URL=f"http://127.0.0.1:{FAKE}", VOICE_GPU_STATE_FILE=str(tmp / "state.json"),
                  GPU0_LEASE_LOCK=str(tmp / "lock"))
import gateway  # noqa: E402

gateway.IDLE_SECONDS = 1  # the env setting has a 30 s floor
fake, asleep, aborted = FastAPI(), False, 0


@fake.get("/is_sleeping")
async def is_sleeping():
    await asyncio.sleep(0.1)  # a starting request holds the gateway's lock while it asks this
    return {"is_sleeping": asleep}


@fake.post("/sleep")
async def sleep():
    global asleep
    asleep = True
    return {}


@fake.post("/wake_up")
async def wake():
    global asleep
    asleep = False
    return {}


@fake.post("/v1/chat/completions")
async def chat(body: dict):
    await asyncio.sleep(body.get("think", 0))
    async def tokens():
        global aborted
        try:
            for _ in range(body["n"]):
                yield b"data: x\n\n"
                await asyncio.sleep(0.05)
        except asyncio.CancelledError:
            aborted += 1
            raise
    return JSONResponse({"error": "bad"}, 400) if body["n"] < 0 else StreamingResponse(tokens())


async def serve(app, port):
    server = uvicorn.Server(uvicorn.Config(app, port=port, log_level="warning"))
    task = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.02)
    return server, task


async def main():
    servers = [await serve(fake, FAKE), await serve(gateway.app, GATEWAY)]
    url = f"http://127.0.0.1:{GATEWAY}/v1/chat/completions"

    async def settles(what):
        for _ in range(60):
            if gateway.active_requests == 0 and gateway.state == "sleeping" and asleep:
                assert json.loads((tmp / "state.json").read_text())["active_requests"] == 0
                return print("ok:", what)
            await asyncio.sleep(0.1)
        raise AssertionError(f"{what}: active={gateway.active_requests} state={gateway.state}")

    async with httpx.AsyncClient(timeout=10) as c:
        assert (await c.post(url, json={"n": 3})).text.count("data") == 3
        await settles("a finished reply")
        assert (await c.post(url, json={"n": -1})).status_code == 400
        await settles("an error reply")
        for _ in range(5):
            async with c.stream("POST", url, json={"n": 1000}) as r:
                async for _ in r.aiter_raw():
                    break  # hang up mid-reply
        await settles("clients that hang up mid-reply")
        assert aborted == 5, f"vLLM keeps generating for {5 - aborted} abandoned replies"
        for _ in range(5):  # interrupting the assistant: the old reply is dropped while the next request starts
            async with c.stream("POST", url, json={"n": 1000}) as r:
                async for _ in r.aiter_raw():
                    next_reply = asyncio.create_task(c.post(url, json={"n": 3}))
                    await asyncio.sleep(0.03)
                    break
            assert (await next_reply).status_code == 200
        await settles("a reply interrupted by the next request")
        for _ in range(3):
            try:
                await c.post(url, json={"n": 1000, "think": 0.5}, timeout=0.3)
            except httpx.ReadTimeout:
                pass
        await settles("clients that leave before the reply starts")
        assert (await c.post(url, json={"n": 3})).status_code == 200
        await settles("a request that wakes voice again")
    for server, task in servers:
        server.should_exit = True
    await asyncio.gather(*(t for _, t in servers))


asyncio.run(main())
