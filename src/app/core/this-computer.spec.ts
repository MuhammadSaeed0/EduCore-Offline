import { describeComputer } from './this-computer';

describe('describeComputer', () => {
  const chrome =
    'ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)';

  it('stays the same across browser and driver versions', () => {
    const here = describeComputer(chrome, 8);
    expect(here).not.toBeNull();
    expect(
      describeComputer(
        'ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11-27.20.100.8681)',
        8,
      ),
    ).toBe(here);
    expect(describeComputer('ANGLE (Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0)', 8)).toBe(
      here,
    );
  });

  it('differs for another graphics card or processor', () => {
    const here = describeComputer(chrome, 8);
    expect(describeComputer(chrome, 4)).not.toBe(here);
    expect(describeComputer(chrome.replace('620', '630'), 8)).not.toBe(here);
  });

  it('says nothing when the browser hides or replaces the graphics card', () => {
    for (const renderer of [
      '',
      null,
      'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
      'ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      'Mesa llvmpipe (LLVM 15.0.7, 256 bits)',
    ]) {
      expect(describeComputer(renderer, 8), String(renderer)).toBeNull();
    }
    expect(describeComputer(chrome, undefined)).toBeNull();
  });
});
