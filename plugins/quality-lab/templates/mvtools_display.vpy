# LunaMPV Quality Lab reference VapourSynth script: MVTools display-rate interpolation.
# Automatically matches mpv display_fps when VapourSynth and mvtools are available.
import vapoursynth as vs

core = vs.core
clip = video_in

src_fps = float(container_fps) if "container_fps" in globals() and container_fps else 23.976
disp_fps = float(display_fps) if "display_fps" in globals() and display_fps else 60.0
target_fps = max(48.0, min(240.0, disp_fps))

if (
    hasattr(core, "mv")
    and src_fps > 0.1
    and src_fps < (target_fps - 2.0)
    and clip.width <= 3840
    and clip.height <= 2160
):
    src_num = int(round(src_fps * 1000))
    src_den = 1000
    dst_num = int(round(target_fps * 1000))
    dst_den = 1000

    clip = core.std.AssumeFPS(clip, fpsnum=src_num, fpsden=src_den)
    sup = core.mv.Super(clip, pel=2, hpad=16, vpad=16)
    bvec = core.mv.Analyse(sup, blksize=16, isb=True, chroma=True, search=3, searchparam=1)
    fvec = core.mv.Analyse(sup, blksize=16, isb=False, chroma=True, search=3, searchparam=1)
    clip = core.mv.BlockFPS(
        clip,
        sup,
        bvec,
        fvec,
        num=dst_num,
        den=dst_den,
        mode=3,
        ml=100,
        thscd1=400,
        thscd2=130,
    )

clip.set_output()
