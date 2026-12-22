import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import shell from '../../src-tauri/src/artifacts/motion_shell.html?raw';

/**
 * The motion preview's wrapper page, run in jsdom: when it loads the motion's page again and
 * where its clock stands then. jsdom loads no frame, so a test says when the page has loaded.
 */
interface State {
  key: string;
  version: string;
  title: string;
  duration: number;
  format: string;
  formats: { id: string; width: number; height: number; url: string }[];
  audio: { url: string; start: number; volume: number }[];
}
interface Shell {
  apply: (state: State) => void;
  play: () => void;
  pause: () => void;
  seek: (t: number) => void;
}

const motion = () => (window as unknown as { __zorvoMotionShell: Shell }).__zorvoMotionShell;
const frame = () => document.querySelector('iframe') as HTMLIFrameElement;

function stateOf(version: string, extra: Partial<State> = {}): State {
  return {
    key: 'm-0123456789abcdef',
    version,
    title: 'Promo',
    duration: 15,
    format: 'wide',
    formats: [
      { id: 'wide', width: 1920, height: 1080, url: 'about:blank#wide' },
      { id: 'tall', width: 1080, height: 1920, url: 'about:blank#tall' },
    ],
    audio: [],
    ...extra,
  };
}

/** The times the page in the frame is seeked to from now on. */
function seeksOf(page: HTMLIFrameElement): number[] {
  const seeks: number[] = [];
  Object.defineProperty(page, 'contentWindow', { value: { postMessage: (message: { t: number }) => seeks.push(message.t) } });
  return seeks;
}

beforeAll(() => {
  const parsed = new DOMParser().parseFromString(shell, 'text/html');
  document.body.innerHTML = '<div id="stage"></div>';
  new Function(parsed.querySelector('script')?.textContent ?? '')();
});

beforeEach(() => {
  motion().apply(stateOf('start', { key: 'm-ffffffffffffffff' }));
  motion().seek(0);
});

describe("the motion preview's wrapper", () => {
  it('keeps the page while the version stays', () => {
    motion().apply(stateOf('one'));
    const page = frame();

    motion().apply(stateOf('one', { title: 'Promo, renamed' }));

    expect(frame()).toBe(page);
  });

  it('loads the page again for another version, at the time it stood', () => {
    motion().apply(stateOf('one'));
    const page = frame();
    motion().seek(6);

    motion().apply(stateOf('two'));

    expect(frame()).not.toBe(page);
    expect(document.querySelectorAll('iframe')).toHaveLength(1);
    const seeks = seeksOf(frame());
    frame().dispatchEvent(new Event('load'));
    expect(seeks).toEqual([6]);
  });

  it('stays inside a video that got shorter', () => {
    motion().apply(stateOf('one'));
    motion().seek(14);

    motion().apply(stateOf('two', { duration: 10 }));

    const seeks = seeksOf(frame());
    frame().dispatchEvent(new Event('load'));
    expect(seeks).toEqual([10]);
  });

  it('loads the page of another format', () => {
    motion().apply(stateOf('one'));

    motion().apply(stateOf('one', { format: 'tall' }));

    expect(frame().src).toBe('about:blank#tall');
  });
});
