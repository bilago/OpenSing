// CD+G: the lyric pictures on karaoke discs, kept in a .cdg file next to the music (an "MP3+G" song).
// The file is a list of 24-byte instructions, 300 for every second of the song, that paint 6 x 12 tiles in 16
// colours on a 300 x 216 screen. This plays them up to a moment in the song and gives back the picture.
// Format: "CD+G Revealed" by Jim Bumgardner (1995).
export const WIDTH = 300, HEIGHT = 216, PER_SECOND = 300;

export function cdg(bytes) {
  const screen = new Uint8Array(WIDTH * HEIGHT); // each pixel's colour number
  const colours = new Uint8Array(16 * 3);
  const palette32 = new Uint32Array(16);
  const image = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  const image32 = new Uint32Array(image.buffer);
  const isLE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  let done = 0, offX = 0, offY = 0, changed = true;

  function syncPalette() {
    for (let i = 0; i < 16; i++) {
      const c = i * 3, r = colours[c], g = colours[c + 1], b = colours[c + 2];
      palette32[i] = isLE ? (0xff000000 | (b << 16) | (g << 8) | r) : ((r << 24) | (g << 16) | (b << 8) | 0xff);
    }
  }
  syncPalette();

  function reset() {
    screen.fill(0);
    colours.fill(0);
    syncPalette();
    done = offX = offY = 0;
    changed = true;
  }

  function tile(d, xor) {
    const c = [d[0] & 15, d[1] & 15], y0 = (d[2] & 31) * 12, x0 = (d[3] & 63) * 6;
    if (y0 + 12 > HEIGHT || x0 + 6 > WIDTH) return;
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 6; x++) {
        const at = (y0 + y) * WIDTH + x0 + x, colour = c[(d[4 + y] >> (5 - x)) & 1];
        screen[at] = xor ? screen[at] ^ colour : colour;
      }
    }
  }

  // Moves the picture a tile left, right, up or down. What leaves one side comes back on the other (copy), or the
  // gap is filled with one colour. The few pixels in between are kept for drawing.
  function scroll(d, copy) {
    const h = (d[1] >> 4) & 3, v = (d[2] >> 4) & 3, fill = d[0] & 15;
    offX = Math.min(d[1] & 7, 5);
    offY = Math.min(d[2] & 15, 11);
    const dx = h === 1 ? 6 : h === 2 ? -6 : 0, dy = v === 1 ? 12 : v === 2 ? -12 : 0;
    if (!dx && !dy) return;
    const old = screen.slice();
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const fx = x - dx, fy = y - dy, inside = fx >= 0 && fx < WIDTH && fy >= 0 && fy < HEIGHT;
        screen[y * WIDTH + x] = inside || copy ? old[((fy + HEIGHT) % HEIGHT) * WIDTH + ((fx + WIDTH) % WIDTH)] : fill;
      }
    }
  }

  function run(p) {
    if ((bytes[p] & 63) !== 9) return; // not a graphics instruction
    const d = bytes.subarray(p + 4, p + 20), what = bytes[p + 1] & 63;
    if (what === 1) screen.fill(d[0] & 15);
    else if (what === 2) {
      for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) if (x < 6 || x >= WIDTH - 6 || y < 12 || y >= HEIGHT - 12) screen[y * WIDTH + x] = d[0] & 15;
    } else if (what === 6 || what === 38) tile(d, what === 38);
    else if (what === 20 || what === 24) scroll(d, what === 24);
    else if (what === 30 || what === 31) {
      for (let i = 0; i < 8; i++) { // 4 bits each of red, green and blue, across two bytes
        const a = d[i * 2] & 63, b = d[i * 2 + 1] & 63;
        colours.set([(a >> 2) * 17, (((a & 3) << 2) | (b >> 4)) * 17, (b & 15) * 17], ((what === 31 ? 8 : 0) + i) * 3);
      }
      syncPalette();
    } else return;
    changed = true;
  }

  // The picture at this many seconds into the song, as RGBA, or null if it's the same as the last one asked for.
  function at(seconds) {
    const upTo = Math.max(0, Math.min(Math.floor(bytes.length / 24), Math.floor(seconds * PER_SECOND)));
    if (upTo < done) reset(); // the song went back: paint it again from the start
    for (; done < upTo; done++) run(done * 24);
    if (!changed) return null;
    changed = false;
    if (!offX && !offY) {
      for (let i = 0, n = WIDTH * HEIGHT; i < n; i++) image32[i] = palette32[screen[i]];
    } else {
      for (let y = 0; y < HEIGHT; y++) {
        const sy = ((y + offY) % HEIGHT) * WIDTH, dy = y * WIDTH;
        for (let x = 0; x < WIDTH; x++) image32[dy + x] = palette32[screen[sy + ((x + offX) % WIDTH)]];
      }
    }
    return image;
  }

  return { at, seconds: bytes.length / 24 / PER_SECOND };
}
