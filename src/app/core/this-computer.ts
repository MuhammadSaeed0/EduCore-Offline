/**
 * What a website can tell about the computer it runs on, the same in any browser there and after
 * the browser is cleared: its graphics card and the number of its processor's threads. It tells
 * two different computers apart, not two of the very same model. Only a hash of it is ever kept,
 * and only on the computer itself.
 */
export async function identifyComputer(): Promise<Uint8Array | null> {
  const description = describeComputer(graphicsCard(), navigator.hardwareConcurrency);
  return description === null
    ? null
    : new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(description)));
}

/** Null when the browser hides the card or draws without one (a remote session, some tests). */
export function describeComputer(
  renderer: string | null,
  threads: number | undefined,
): string | null {
  // "ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)": only
  // the card's own name, as the rest changes with the browser and the driver.
  const card = (renderer ?? '')
    .toLowerCase()
    .replace(/^angle \((?:[a-z ]+, )?/, '')
    .replace(/ direct3d.*$/, '')
    .replace(/ \(0x[0-9a-f]+\)/, '')
    .trim();
  if (!card || !threads || /swiftshader|basic render|llvmpipe|softpipe|software/.test(card)) {
    return null;
  }
  return `${card}|${threads}`;
}

function graphicsCard(): string | null {
  // On a laptop with two cards, always the same one.
  const gl = document.createElement('canvas').getContext('webgl', { powerPreference: 'low-power' });
  if (!gl) {
    return null;
  }
  const names = gl.getExtension('WEBGL_debug_renderer_info');
  const name = names ? (gl.getParameter(names.UNMASKED_RENDERER_WEBGL) as unknown) : null;
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return typeof name === 'string' ? name : null;
}
