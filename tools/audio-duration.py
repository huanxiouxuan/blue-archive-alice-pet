# -*- coding: utf-8 -*-
"""测量 wav / ogg 时长。ogg 走 Ogg 页面 granule 解析，无需 ffmpeg。"""
import wave, struct, sys, os, glob

def wav_dur(p):
    w = wave.open(p, 'rb')
    sr, n = w.getframerate(), w.getnframes()
    ch, sw = w.getnchannels(), w.getsampwidth()
    w.close()
    return n / sr, f"{sr}Hz ch={ch} {sw*8}bit"

def ogg_dur(p):
    data = open(p, 'rb').read()
    pos, last, codec = 0, 0, None
    while True:
        i = data.find(b'OggS', pos)
        if i < 0:
            break
        if i + 27 > len(data):
            break
        gran = struct.unpack('<q', data[i + 6:i + 14])[0]
        nseg = data[i + 26]
        segs = data[i + 27:i + 27 + nseg]
        body = i + 27 + nseg
        blen = sum(segs)
        if gran > 0:
            last = gran
        if codec is None:
            head = data[body:body + 8]
            if head.startswith(b'OpusHead'):
                codec = 'opus'
            elif head.startswith(b'\x01vorbis'):
                codec = 'vorbis'
        pos = body + blen
    sr = 48000 if codec == 'opus' else 44100
    return last / sr, f"{codec} {'48k' if codec=='opus' else 'vorbis'}"

paths = sys.argv[1:] or sorted(glob.glob('*.wav') + glob.glob('*.ogg'))
total = 0.0
for p in paths:
    try:
        d, info = (wav_dur(p) if p.lower().endswith('.wav') else ogg_dur(p))
    except Exception as e:
        print(f"{os.path.basename(p):30} 读取失败 {e}")
        continue
    total += d
    print(f"{os.path.basename(p):30} {d:7.2f}s  {info}")
print(f"{'合计':30} {total:7.2f}s  ({total/60:.2f} 分钟)")
