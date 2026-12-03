import sys
from rembg import remove
from PIL import Image

inp, out = sys.argv[1], sys.argv[2]
img = Image.open(inp).convert("RGBA")
result = remove(img)
result.save(out)
