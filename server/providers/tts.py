import sys
import asyncio
import edge_tts

VOICE = "en-US-AriaNeural"

async def main():
    text = sys.argv[1]
    out = sys.argv[2]
    await edge_tts.Communicate(text, VOICE).save(out)

asyncio.run(main())
