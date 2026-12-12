import { describe, expect, test } from 'bun:test';
import { pathToFileURL } from 'node:url';
import {
  convertStaticHtmlToMarkdown,
  isInteractiveHtmlWidget,
  transformAgentEmbedsInMarkdown,
} from '../src/ui/agent_embed';

describe('agent_embed — local HTML artifact widget rendering', () => {
  test('detects static vs interactive HTML widgets accurately', () => {
    expect(isInteractiveHtmlWidget('<h1>Report</h1><table><tr><th>A</th><td>1</td></tr></table>')).toBe(false);
    expect(isInteractiveHtmlWidget('<div><script>alert(1)</script></div>')).toBe(true);
    expect(isInteractiveHtmlWidget('<form><input type="text" /></form>')).toBe(true);
    expect(isInteractiveHtmlWidget('<button onclick="run()">Run</button>')).toBe(true);
    expect(isInteractiveHtmlWidget('<div onmouseover="hi()">Hover</div>')).toBe(true);
  });

  test('converts static HTML reports, lists, links, and tables into GFM Markdown', () => {
    const html = `
      <!doctype html>
      <html>
        <head><title>Ignored Title</title><style>body { color: red; }</style></head>
        <body>
          <h1>Build Summary</h1>
          <p>Status: <strong>Passed</strong> &amp; verified.</p>
          <table>
            <tr><th>Module</th><th>Latency | P95</th></tr>
            <tr><td>proxy</td><td>12ms</td></tr>
            <tr><td>updater</td><td><em>45ms</em></td></tr>
          </table>
          <ul>
            <li>Check <a href="https://example.com/report">Details</a></li>
            <li>No warnings</li>
          </ul>
        </body>
      </html>
    `;

    const md = convertStaticHtmlToMarkdown(html);
    expect(md).toContain('# Build Summary');
    expect(md).toContain('Status: **Passed** & verified.');
    expect(md).toContain('| Module | Latency \\| P95 |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| proxy | 12ms |');
    expect(md).toContain('| updater | *45ms* |');
    expect(md).toContain('- Check [Details](https://example.com/report)');
    expect(md).toContain('- No warnings');
    expect(md).not.toContain('Ignored Title');
    expect(md).not.toContain('color: red');
  });

  test('renders static <agent-embed> inline and interactive/missing widgets as localized clickable file:// links while ignoring code blocks', () => {
    const workspace = '/tmp/oma-embed-workspace';
    const staticHtml = '<h2>Summary</h2><table><tr><th>Key</th><th>Val</th></tr><tr><td>Ok</td><td>100%</td></tr></table>';
    const interactiveHtml = '<div><canvas id="chart"></canvas><script>draw()</script></div>';

    const files: Record<string, string> = {
      '/tmp/oma-embed-workspace/reports/static.html': staticHtml,
      '/tmp/oma-embed-workspace/widgets/chart.html': interactiveHtml,
    };

    const readFileFn = (resolvedPath: string) => {
      const content = files[resolvedPath];
      return content !== undefined ? { html: content, mtimeMs: 1 } : null;
    };

    const input = [
      'Here is the report:',
      '<agent-embed src="reports/static.html" />',
      'Interactive chart:',
      '<agent-embed path="widgets/chart.html" title="Latency Chart"></agent-embed>',
      'Missing widget:',
      '<agent-embed file="/tmp/missing/widget.html" />',
      '```html',
      '<agent-embed src="reports/static.html" />',
      '```',
      'Inline `<agent-embed src="widgets/chart.html" />` stays literal.',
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
      `> Interactive widget: [Latency Chart](${pathToFileURL('/tmp/oma-embed-workspace/widgets/chart.html').href})`,
    );
    expect(enOut).toContain(
      `> Interactive widget: [widget.html](${pathToFileURL('/tmp/missing/widget.html').href})`,
    );
    expect(enOut).toContain('```html\n<agent-embed src="reports/static.html" />\n```');
    expect(enOut).toContain('Inline `<agent-embed src="widgets/chart.html" />` stays literal.');

    const zhOut = transformAgentEmbedsInMarkdown(
      '<agent-embed path="widgets/chart.html" title="延迟图表" />',
      { cwd: workspace, locale: 'zh-CN', readFileFn },
    );
    expect(zhOut).toBe(
      `> 交互式小部件: [延迟图表](${pathToFileURL('/tmp/oma-embed-workspace/widgets/chart.html').href})`,
    );
  });
});
