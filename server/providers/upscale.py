import sys
from PIL import Image

inp, out = sys.argv[1], sys.argv[2]
img = Image.open(inp)
w, h = img.size
img.resize((w * 2, h * 2), Image.LANCZOS).save(out)
