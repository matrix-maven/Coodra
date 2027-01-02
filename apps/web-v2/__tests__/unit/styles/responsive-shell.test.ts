import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** COOD-122: guards on the app shell's responsive and scrollbar rules. */
const css = readFileSync(new URL('../../../app/globals.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Every `@media (max-width: N px)` block, with its body. */
const media = [...css.matchAll(/@media \(max-width: (\d+)px\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)].map((m) => ({
  maxWidth: Number(m[1]),
  body: m[2] ?? '',
}));

/** Widths whose viewport satisfies a block that collapses the shell to one column. */
const stacksAt = (width: number) =>
  media.some((m) => width <= m.maxWidth && /\.app\s*\{[^}]*grid-template-columns:\s*1fr/.test(m.body));

const rule = (selector: string, source = css) =>
  new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.()>:]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(source)?.[1] ?? '';

describe('app shell layout', () => {
  it.each([1920, 1440, 1280, 1024])('keeps the sidebar beside the content at %ipx', (width) => {
    expect(stacksAt(width)).toBe(false);
  });

  it.each([768, 390])('stacks the sidebar above the content at %ipx', (width) => {
    expect(stacksAt(width)).toBe(true);
  });

  it('lets the sidebar grow only when it is stacked', () => {
    const released = media.filter((m) => /\.side\s*\{[^}]*height:\s*auto/.test(m.body)).map((m) => m.maxWidth);
    expect(released).toEqual([900]);
    expect(rule('.side')).toMatch(/position:\s*sticky;[^;]*top:\s*0;[^;]*height:\s*100vh/);
  });

  it('scrolls wide tables inside their card below the desktop breakpoint', () => {
    const narrow = media.find((m) => m.maxWidth === 1180)?.body ?? '';
    expect(rule('.card:has(> .tbl)', narrow)).toMatch(/overflow-x:\s*auto/);
  });

  it('gives the sidebar scrollbar a dark, transparent track', () => {
    const nav = rule('.side__nav');
    expect(nav).toMatch(/overflow-y:\s*auto/);
    expect(nav).toMatch(/scrollbar-color:\s*var\(--rule-strong\)\s+transparent/);
  });

  // Fixed column tracks cannot shrink into the space beside the sidebar (found by browser QA).
  it.each([
    '.dash-grid',
    '.tpl-grid',
    '.split-grid',
    '.mode-grid',
    '.step-grid',
    '.run-grid',
    '.head',
  ])('reflows %s below the desktop breakpoint', (grid) => {
    const narrow = media.find((m) => m.maxWidth === 1180)?.body ?? '';
    const block = [...narrow.matchAll(/([^{}]+)\{([^}]*)\}/g)].find((m) =>
      m[1]
        ?.split(',')
        .map((x) => x.trim())
        .includes(grid),
    );
    expect(block?.[2]).toMatch(/grid-template-columns:\s*(repeat\(3, )?minmax\(0, 1fr\)/);
  });

  it.each(['.pack-grid', '.ks-grid'])('lets %s drop columns beside the sidebar', (grid) => {
    const narrow = media.find((m) => m.maxWidth === 1180)?.body ?? '';
    expect(rule(grid, narrow)).toMatch(/grid-template-columns:\s*(repeat\(auto-fill, )?minmax\(/);
  });

  it('keeps the search hint wide enough for its shortcut', () => {
    expect(css).toMatch(/\.topbar__search \{ flex: 0 1 200px; min-width: 96px; \}/);
  });

  it('gives the project dropdown the same dark scrollbar', () => {
    expect(rule('.side__project-list', css)).toMatch(/scrollbar-color:\s*var\(--rule-strong\) transparent/);
    const sidebar = readFileSync(new URL('../../../components/Sidebar.tsx', import.meta.url), 'utf8');
    expect(sidebar).toContain('className="side__project-list"');
  });

  it('wraps long project names inside the sidebar at every width', () => {
    expect(css).toMatch(/\.side__project-name, \.side__project-slug \{ overflow-wrap: anywhere; \}/);
  });

  it('wraps header buttons and keeps the current breadcrumb readable beside the sidebar', () => {
    expect(css).toMatch(/\.head__actions \{ flex-wrap: wrap; \}/);
    expect(css).toMatch(/\.crumbs > strong \{[^}]*min-width: 9ch/);
  });

  it('wraps the service rows to whatever width is left', () => {
    const narrow = media.find((m) => m.maxWidth === 1180)?.body ?? '';
    expect(rule('.svc-row', narrow)).toMatch(/repeat\(auto-fit, minmax\(140px, 1fr\)\)/);
  });

  it.each([
    'context-packs/[id]/page.tsx',
    'kill-switches/page.tsx',
    'decisions/[id]/page.tsx',
    'onboarding/solo/page.tsx',
    'onboarding/team/join/page.tsx',
    'runs/[id]/page.tsx',
    'onboarding/team/page.tsx',
    'templates/page.tsx',
    'welcome/page.tsx',
    'workspace/page.tsx',
  ])('keeps %s free of inline columns that would override the reflow', (page) => {
    const source = readFileSync(new URL(`../../../app/${page}`, import.meta.url), 'utf8');
    expect(source).not.toMatch(
      /gridTemplateColumns: '(1\.4fr 1fr|1fr 380px|1fr 200px 200px 140px|repeat\(2, 1fr\))'|repeat\(\$\{STEPS/,
    );
  });
});
