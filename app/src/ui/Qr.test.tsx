import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { parseCode, Scanner } from './Qr';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'mediaDevices');
});

describe('Qr', () => {
  it('extracts a pairing code from the QR payload', () => {
    expect(parseCode('PERTO:k7m4-qx2p')).toBe('K7M4-QX2P');
    expect(parseCode('outra coisa')).toBeNull();
  });

  it('keeps the camera stream open when only onCode changes', async () => {
    const stop = vi.fn();
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    const { rerender, unmount } = render(<Scanner onCode={() => {}} onClose={() => {}} />);
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    rerender(<Scanner onCode={() => {}} onClose={() => {}} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    unmount();
    expect(stop).toHaveBeenCalled();
  });
});
