import { describe, expect, it } from 'vitest';
import {
  applyThemeToDocument,
  getSystemTheme,
  loadThemePreference,
  normalizeThemePreference,
  resolveTheme,
  saveThemePreference,
  THEME_STORAGE_KEY,
} from './theme';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    dump: () => Object.fromEntries(map),
  };
}

describe('theme preference persistence & resolution', () => {
  it('defaults to system when storage is empty or unavailable', () => {
    expect(loadThemePreference(createMemoryStorage())).toBe('system');
    expect(loadThemePreference(null)).toBe('system');
  });

  it('persists and loads valid preferences under THEME_STORAGE_KEY', () => {
    const storage = createMemoryStorage();
    saveThemePreference('light', storage);
    expect(storage.dump()).toEqual({ [THEME_STORAGE_KEY]: 'light' });
    expect(loadThemePreference(storage)).toBe('light');

    saveThemePreference('dark', storage);
    expect(loadThemePreference(storage)).toBe('dark');

    saveThemePreference('system', storage);
    expect(loadThemePreference(storage)).toBe('system');
  });

  it('falls back to system on invalid or corrupted storage values', () => {
    expect(loadThemePreference(createMemoryStorage({ [THEME_STORAGE_KEY]: 'sepia' }))).toBe(
      'system',
    );
    expect(loadThemePreference(createMemoryStorage({ [THEME_STORAGE_KEY]: '' }))).toBe('system');
    expect(loadThemePreference(createMemoryStorage({ [THEME_STORAGE_KEY]: '{"a":1}' }))).toBe(
      'system',
    );
    expect(normalizeThemePreference(null)).toBe('system');
    expect(normalizeThemePreference(42)).toBe('system');
  });

  it('handles throwing storage gracefully', () => {
    const broken = {
      getItem: () => {
        throw new Error('storage blocked');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      },
    };
    expect(loadThemePreference(broken)).toBe('system');
    expect(() => saveThemePreference('dark', broken)).not.toThrow();
  });

  it('resolves system preference from OS color scheme and explicit preferences directly', () => {
    expect(resolveTheme('system', 'dark')).toBe('dark');
    expect(resolveTheme('system', 'light')).toBe('light');
    expect(resolveTheme('dark', 'light')).toBe('dark');
    expect(resolveTheme('light', 'dark')).toBe('light');
  });

  it('detects system theme via matchMedia', () => {
    expect(getSystemTheme(() => ({ matches: true }))).toBe('dark');
    expect(getSystemTheme(() => ({ matches: false }))).toBe('light');
    expect(
      getSystemTheme(() => {
        throw new Error('unsupported');
      }),
    ).toBe('dark');
  });

  it('applies dataset.theme and colorScheme to a root element', () => {
    const fakeRoot = {
      dataset: {} as DOMStringMap,
      style: { colorScheme: '' } as CSSStyleDeclaration,
    } as unknown as HTMLElement;

    applyThemeToDocument('light', fakeRoot);
    expect(fakeRoot.dataset.theme).toBe('light');
    expect(fakeRoot.style.colorScheme).toBe('light');

    applyThemeToDocument('dark', fakeRoot);
    expect(fakeRoot.dataset.theme).toBe('dark');
    expect(fakeRoot.style.colorScheme).toBe('dark');
  });
});
