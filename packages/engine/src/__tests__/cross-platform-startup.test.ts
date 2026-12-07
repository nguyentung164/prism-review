import { describe, expect, it } from 'vitest';
import { isDirectServerExecution, stripWindowsVerbatimPrefix } from '../server.js';

describe('Cross-Platform Bundled Engine Startup (Windows, Linux, macOS)', () => {
  it('strips Windows \\\\?\\ and \\\\?\\UNC\\ verbatim prefixes without mutating POSIX paths', () => {
    expect(
      stripWindowsVerbatimPrefix('\\\\?\\C:\\Program Files\\PrismReview\\engine\\dist\\server.js')
    ).toBe('C:\\Program Files\\PrismReview\\engine\\dist\\server.js');
    expect(stripWindowsVerbatimPrefix('\\\\?\\UNC\\fileserver\\share\\prism\\server.js')).toBe(
      '\\\\fileserver\\share\\prism\\server.js'
    );
    expect(stripWindowsVerbatimPrefix('\\\\.\\C:\\Users\\NQT\\server.js')).toBe(
      'C:\\Users\\NQT\\server.js'
    );
    expect(stripWindowsVerbatimPrefix('/tmp/.mount_PrismR123/usr/lib/engine/dist/server.js')).toBe(
      '/tmp/.mount_PrismR123/usr/lib/engine/dist/server.js'
    );
  });

  it('detects direct execution when Tauri on Windows passes a \\\\?\\ verbatim path to node.exe', () => {
    const winArgv1 = '\\\\?\\C:\\Program Files\\PrismReview\\engine\\dist\\server.js';
    const winModuleUrl = 'file:///C:/Program%20Files/PrismReview/engine/dist/server.js';

    expect(isDirectServerExecution(winArgv1, winModuleUrl, {}, 'win32')).toBe(true);
  });

  it('detects direct execution on Windows even with drive-letter case differences', () => {
    const winArgv1 = 'c:\\Program Files\\PrismReview\\engine\\dist\\server.js';
    const winModuleUrl = 'file:///C:/Program%20Files/PrismReview/engine/dist/server.js';

    expect(isDirectServerExecution(winArgv1, winModuleUrl, {}, 'win32')).toBe(true);
  });

  it('always starts when PRISM_ENGINE_AUTOSTART=1 is provided by Tauri host', () => {
    expect(
      isDirectServerExecution(
        '/unrelated/launcher.js',
        'file:///tmp/.mount_PrismR/usr/lib/PrismReview/engine/dist/server.js',
        { PRISM_ENGINE_AUTOSTART: '1' },
        'linux'
      )
    ).toBe(true);
  });

  it('does NOT auto-start when imported as a module by Vitest or another script', () => {
    expect(
      isDirectServerExecution(
        '/tmp/other-script.js',
        'file:///Users/dev/prism-review/packages/engine/dist/server.js',
        {},
        'linux'
      )
    ).toBe(false);
    expect(
      isDirectServerExecution(
        undefined,
        'file:///Users/dev/prism-review/packages/engine/dist/server.js',
        {},
        'darwin'
      )
    ).toBe(false);
  });
});
