import { describe, expect, test } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { transformAgentEmbedsInMarkdown } from '../src/ui/agent_embed';

describe('agent_embed — agy 1.6.2 companion .md and link fallback', () => {
  test('renders sibling .md for local HTML <agent-embed> and shows clickable file:// links when missing, while ignoring code blocks', () => {
    const workspace = '/tmp/oma-embed-workspace';
    const readCalls: string[] = [];

    const files: Record<string, string> = {
      '/tmp/oma-embed-workspace/reports/summary.md': '## Summary\n\n| Key | Val |\n| --- | --- |\n| Ok | 100% |',
      '/tmp/oma-embed-workspace/reports/empty.md': '   \n\t  ',
    };

    const readFileFn = (resolvedPath: string) => {
      readCalls.push(resolvedPath);
      const content = files[resolvedPath];
      return content !== undefined ? { content, mtimeMs: 1 } : null;
    };

    const input = [
      'Here is the report:',
      '<agent-embed src="reports/summary.html" />',
      'HTML without companion markdown:',
      '<agent-embed path="reports/raw-only.html" title="Raw Report"></agent-embed>',
      'HTML with empty companion markdown:',
      '<agent-embed src="reports/empty.html" title="Empty MD" />',
      'Non-HTML target:',
      '<agent-embed src="reports/data.json" title="Data File" />',
      'Missing widget:',
      '<agent-embed file="/tmp/missing/widget.html" />',
      '```html',
      '<agent-embed src="reports/summary.html" />',
      '```',
      'Inline `<agent-embed src="reports/raw-only.html" />` stays literal.',
    ].join('\n');

    const enOut = transformAgentEmbedsInMarkdown(input, {
      cwd: workspace,
      locale: 'en',
      readFileFn,
    });
    expect(enOut).toContain('## Summary');
    expect(enOut).toContain('| Key | Val |');
    expect(enOut).toContain('| Ok | 100% |');
    expect(enOut).toContain(
      `> Interactive widget: [Raw Report](${pathToFileURL('/tmp/oma-embed-workspace/reports/raw-only.html').href})`,
    );
    expect(enOut).toContain(
      `> Interactive widget: [Empty MD](${pathToFileURL('/tmp/oma-embed-workspace/reports/empty.html').href})`,
    );
    expect(enOut).toContain(
      `> Interactive widget: [Data File](${pathToFileURL('/tmp/oma-embed-workspace/reports/data.json').href})`,
    );
    expect(enOut).toContain(
      `> Interactive widget: [widget.html](${pathToFileURL('/tmp/missing/widget.html').href})`,
    );
    expect(enOut).toContain('```html\n<agent-embed src="reports/summary.html" />\n```');
    expect(enOut).toContain('Inline `<agent-embed src="reports/raw-only.html" />` stays literal.');
    expect(readCalls).toEqual([
      '/tmp/oma-embed-workspace/reports/summary.md',
      '/tmp/oma-embed-workspace/reports/raw-only.md',
      '/tmp/oma-embed-workspace/reports/empty.md',
      '/tmp/missing/widget.md',
    ]);

    const zhOut = transformAgentEmbedsInMarkdown(
      '<agent-embed path="reports/raw-only.html" title="延迟图表" />',
      { cwd: workspace, locale: 'zh-CN', readFileFn },
    );
    expect(zhOut).toBe(
      `> 交互式小部件: [延迟图表](${pathToFileURL('/tmp/oma-embed-workspace/reports/raw-only.html').href})`,
    );
  });

  test('blocks remote file:// hosts, control characters, external URLs, and UNC paths while allowing valid local file:// URIs', () => {
    const workspace = '/tmp/oma-embed-workspace';
    const htmlPath = '/tmp/oma-embed-workspace/reports/report.htm';
    const mdPath = '/tmp/oma-embed-workspace/reports/report.md';
    const readCalls: string[] = [];

    const readFileFn = (resolvedPath: string) => {
      readCalls.push(resolvedPath);
      if (resolvedPath === mdPath) {
        return { content: '### Valid Local', mtimeMs: 1 };
      }
      return null;
    };

    const validFileUri = pathToFileURL(htmlPath).href;
    const localhostFileUri = `file://localhost${htmlPath}`;
    expect(
      transformAgentEmbedsInMarkdown(`<agent-embed src="${validFileUri}" />`, {
        cwd: workspace,
        readFileFn,
      }),
    ).toBe('### Valid Local');
    expect(
      transformAgentEmbedsInMarkdown(`<agent-embed src="${localhostFileUri}" />`, {
        cwd: workspace,
        readFileFn,
      }),
    ).toBe('### Valid Local');
    expect(readCalls).toEqual([mdPath, mdPath]);

    readCalls.length = 0;

    const blockedInputs = [
      '<agent-embed src="file://evil.example/share/a.html" title="Remote File" />',
      '<agent-embed src="file:///tmp/a%00.html" title="Null Byte" />',
      '<agent-embed src="reports/\u202eevil.html" title="Bidi\x1b[31mTitle" />',
      '<agent-embed src="https://evil.example/report.html" title="External HTTPS" />',
      '<agent-embed src="javascript:alert(1)" title="JS Scheme" />',
      '<agent-embed src="//evil.example/share/a.html" title="POSIX UNC" />',
      '<agent-embed src="\\\\evil.example\\share\\a.html" title="Win UNC" />',
    ];

    for (const input of blockedInputs) {
      const out = transformAgentEmbedsInMarkdown(input, { cwd: workspace, locale: 'en', readFileFn });
      expect(out).not.toContain('](');
      expect(out).not.toContain('file://');
      expect(out).not.toContain('https://');
      expect(out).not.toContain('javascript:');
      expect(out).not.toContain('\x1b');
      expect(out).toStartWith('> Interactive widget');
    }

    expect(readCalls).toEqual([]);
  });
});
