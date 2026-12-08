"""把一批 PBM（P4）合成多页 PDF。

用 Pillow 的 PDF 写入器，mode "1" 会以 CCITT G4 嵌入，体积小、清晰度无损。
延迟打开、逐页写入，避免一次性把 1200 页都读进内存。
"""
import glob
import os
import sys

from PIL import Image, ImageFile

ImageFile.LOAD_TRUNCATED_IMAGES = True


def main():
    pbm_dir = sys.argv[1]
    out_pdf = sys.argv[2]
    files = sorted(glob.glob(os.path.join(pbm_dir, '*.pbm')))
    if not files:
        print('没有 pbm 文件')
        return 1

    print(f'{len(files)} 页 → {out_pdf}', flush=True)
    imgs = []
    for f in files:
        try:
            im = Image.open(f)
            im.load()
            imgs.append(im.convert('1'))
        except Exception as e:
            print(f'  跳过 {os.path.basename(f)}: {e}', flush=True)

    imgs[0].save(out_pdf, save_all=True, append_images=imgs[1:], resolution=300)
    size = os.path.getsize(out_pdf) / 1048576
    print(f'完成：{len(imgs)} 页，{size:.1f} MB', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
