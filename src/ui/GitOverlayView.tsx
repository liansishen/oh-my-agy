import type { EditEvent, JSX, SpanData, Tone, UndoEvent } from '@stencil-hq/tern';
import { createTranslator, type SupportedLocale } from '../i18n';
import {
  buildGitSidebarEntries,
  filterGitFiles,
  gitFileKey,
  type GitChangeArea,
  type GitChangedFile,
  type GitChangeKind,
  type GitDiffViewMode,
  type GitFocusedField,
  type GitOverlayState,
  type GitSidebarEntry,
  type GitSidebarStyle,
} from '../state/git_tui';

export const GIT_FILTER_INPUT_ID = 'layer.git.app.side.filter.input';
export const GIT_SUMMARY_INPUT_ID = 'layer.git.app.side.commit.summary.input';
export const GIT_BODY_EDITOR_ID = 'layer.git.app.side.commit.body';
export const GIT_LIST_UNSTAGED_PREFIX = 'layer.git.app.side.changes.unstaged.';
export const GIT_LIST_STAGED_PREFIX = 'layer.git.app.side.changes.staged.';
export const GIT_LIST_COMMIT_PREFIX = 'layer.git.app.side.commit-wrap.commit-files.';

const SUMMARY_LIMIT = 72;
export const GIT_NARROW_MAX_COLS = 100;

export interface GitOverlayCallbacks {
  readonly onClose: () => void;
  readonly onRefresh: () => void;
  readonly onSelectFile: (file: GitChangedFile) => void;
  readonly onStepFile: (delta: -1 | 1) => void;
  readonly onSetViewMode: (mode: GitDiffViewMode) => void;
  readonly onToggleWrap: () => void;
  readonly onToggleIgnoreWhitespace: () => void;
  readonly onSetSidebarStyle: (style: GitSidebarStyle) => void;
  readonly onToggleSectionFold: (area: 'unstaged' | 'staged') => void;
  readonly onToggleDirFold: (dirKey: string) => void;
  readonly onStageFile: (file: GitChangedFile) => void;
  readonly onUnstageFile: (file: GitChangedFile) => void;
  readonly onStageAll: () => void;
  readonly onUnstageAll: () => void;
  readonly onFocusField: (field: GitFocusedField) => void;
  readonly onFilterEdit: (ev: EditEvent) => void;
  readonly onFilterUndo: (ev: UndoEvent) => void;
  readonly onClearFilter: () => void;
  readonly onSummaryEdit: (ev: EditEvent) => void;
  readonly onSummaryUndo: (ev: UndoEvent) => void;
  readonly onBodyEdit: (ev: EditEvent) => void;
  readonly onBodyUndo: (ev: UndoEvent) => void;
  readonly onToggleAmend: () => void;
  readonly onCommit: () => void;
}

export interface GitOverlayViewProps {
  readonly locale?: SupportedLocale;
  readonly git: GitOverlayState;
  readonly terminalCols?: number;
  readonly callbacks: GitOverlayCallbacks;
}

const KIND_LETTER: Readonly<Record<GitChangeKind, string>> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: '?',
  conflicted: '!',
};

const KIND_TONE: Readonly<Record<GitChangeKind, Tone>> = {
  modified: 'warning',
  added: 'success',
  deleted: 'error',
  renamed: 'info',
  copied: 'info',
  untracked: 'muted',
  conflicted: 'error',
};

const KIND_LABEL_ZH: Readonly<Record<GitChangeKind, string>> = {
  modified: '已修改',
  added: '已新增',
  deleted: '已删除',
  renamed: '已重命名',
  copied: '已复制',
  untracked: '未跟踪',
  conflicted: '冲突',
};

function sanitizeGitNodeKey(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned : fallback;
}

function findSelectedFile(git: GitOverlayState): GitChangedFile | null {
  const snap = git.snapshot;
  if (!snap || !git.selectedFileKey) return null;
  if (snap.clean) {
    return (
      snap.headCommit?.files.find(f => gitFileKey('commit', f.path) === git.selectedFileKey) ?? null
    );
  }
  return (
    snap.unstaged.find(f => gitFileKey('unstaged', f.path) === git.selectedFileKey) ??
    snap.staged.find(f => gitFileKey('staged', f.path) === git.selectedFileKey) ??
    null
  );
}

function renderFileList(
  listKey: 'unstaged' | 'staged' | 'commit-files',
  listPrefix: string,
  entries: readonly GitSidebarEntry[],
  selectedFileKey: string | null,
  style: GitSidebarStyle,
  emptyText: string,
  isZh: boolean,
  callbacks: GitOverlayCallbacks,
): JSX.Element {
  const usedKeys = new Set<string>();
  const keyToEntry = new Map<string, GitSidebarEntry>();
  const keyedEntries = entries.map((entry, idx) => {
    let nodeKey = sanitizeGitNodeKey(entry.key, `entry-${idx}`);
    if (usedKeys.has(nodeKey)) {
      nodeKey = `${nodeKey}_${idx}`;
    }
    usedKeys.add(nodeKey);
    keyToEntry.set(nodeKey, entry);
    return { entry, nodeKey };
  });

  const selectedEntry = keyedEntries.find(e => e.entry.key === selectedFileKey);
  const selectedNodeId = selectedEntry ? `${listPrefix}${selectedEntry.nodeKey}` : undefined;

  const resolveEntry = (raw: string | undefined): GitSidebarEntry | undefined => {
    if (!raw) return undefined;
    const stripped = raw.startsWith(listPrefix) ? raw.slice(listPrefix.length) : raw;
    return keyToEntry.get(stripped);
  };

  const handleSelect = (raw: string | undefined) => {
    const entry = resolveEntry(raw);
    if (!entry) return;
    if (entry.kind === 'dir') {
      callbacks.onToggleDirFold(entry.key);
      return;
    }
    if (entry.file) {
      callbacks.onSelectFile(entry.file);
    }
  };

  const handleActivate = (raw: string | undefined) => {
    const entry = resolveEntry(raw);
    if (!entry) return;
    if (entry.kind === 'dir') {
      callbacks.onToggleDirFold(entry.key);
      return;
    }
    if (!entry.file) return;
    if (entry.file.area === 'unstaged') {
      callbacks.onStageFile(entry.file);
    } else if (entry.file.area === 'staged') {
      callbacks.onUnstageFile(entry.file);
    } else {
      callbacks.onSelectFile(entry.file);
    }
  };

  return (
    <list
      key={listKey}
      role="omp.app.git.files"
      selected={selectedNodeId}
      empty={emptyText}
      actions={{ click: 'select', dblclick: 'activate' }}
      onSelect={ev => handleSelect(ev.item)}
      onActivate={ev => handleActivate(ev.item)}
      onAction={{
        select: ev =>
          handleSelect(
            typeof ev.item === 'string'
              ? ev.item
              : typeof ev.value === 'string'
                ? ev.value
                : undefined,
          ),
        activate: ev =>
          handleActivate(
            typeof ev.item === 'string'
              ? ev.item
              : typeof ev.value === 'string'
                ? ev.value
                : undefined,
          ),
      }}
    >
      {keyedEntries.map(({ entry, nodeKey }) => {
        if (entry.kind === 'dir') {
          return (
            <item
              key={nodeKey}
              label={entry.dirName ?? ''}
              icon="folder"
              role={`omp.app.git.dir-d${entry.depth}`}
              tone={entry.collapsed ? 'muted' : undefined}
            />
          );
        }
        const file = entry.file!;
        const slash = file.path.lastIndexOf('/');
        const label: SpanData[] =
          style === 'tree' || slash < 0
            ? [{ t: file.path.slice(slash + 1) }]
            : [
                { t: file.path.slice(0, slash + 1), s: 'dim' },
                { t: file.path.slice(slash + 1) },
              ];
        const stats: SpanData[] = [];
        if (file.additions) stats.push({ t: `+${file.additions}`, s: 'ins num' });
        if (file.deletions) {
          stats.push({ t: `${stats.length > 0 ? ' ' : ''}−${file.deletions}`, s: 'del num' });
        }
        return (
          <item
            key={nodeKey}
            label={label}
            detail={
              file.origPath
                ? [{ t: isZh ? `来自 ${file.origPath}` : `from ${file.origPath}`, s: 'dim' }]
                : undefined
            }
            value={stats.length > 0 ? stats : undefined}
            hint={[KIND_LETTER[file.kind]]}
            tone={KIND_TONE[file.kind]}
            role={`omp.app.git.file-d${style === 'tree' ? entry.depth : 0}`}
            title={
              isZh
                ? `${KIND_LABEL_ZH[file.kind]}：${file.path}${
                    file.area === 'unstaged'
                      ? '（双击或按空格暂存）'
                      : file.area === 'staged'
                        ? '（双击或按空格取消暂存）'
                        : ''
                  }`
                : `${file.kind}: ${file.path}${
                    file.area === 'unstaged'
                      ? ' (double-click or Space to stage)'
                      : file.area === 'staged'
                        ? ' (double-click or Space to unstage)'
                        : ''
                  }`
            }
          />
        );
      })}
    </list>
  );
}

/**
 * Fullscreen Git UI aligned 1:1 with `omp`'s native `omp.app.git` TSP surface
 * (automatically styled by Tern's preloaded `omp-apps.css`):
 * - Left main diff pane with toolbar (path, `+a −d`, scope badge, prev/next file,
 *   Split/Inline/File segmented control, wrap, refresh, Stage/Unstage file, Close)
 *   and native `<diff role="omp.app.git.diff">`
 * - Right sidebar (`omp.app.git.side`):
 *   - Dirty tree: `N changes on <branch>`, Path/Tree toggle, collapsible Unstaged/Staged
 *     lists with Stage all / Unstage all, and docked Summary/Description/Amend/Commit form
 *   - Clean tree: HEAD commit card (subject, message, author avatar, metadata `<kv>`)
 *     over HEAD commit's changed files
 */
export function GitOverlayView(props: GitOverlayViewProps): JSX.Element {
  const { locale = 'en', git, terminalCols, callbacks } = props;
  const isZh = locale === 'zh-CN';
  const tr = createTranslator(locale);
  const snap = git.snapshot;
  const selectedFile = findSelectedFile(git);

  const renderToolbar = (isNarrow: boolean): JSX.Element => {
    const leftNodes: JSX.Element[] = [];
    if (selectedFile) {
      const slash = selectedFile.path.lastIndexOf('/');
      leftNodes.push(
        <text
          key="path"
          role="omp.app.git.path"
          truncate="start"
          title={
            selectedFile.origPath
              ? `${selectedFile.origPath} → ${selectedFile.path}`
              : selectedFile.path
          }
          spans={[
            { t: selectedFile.path.slice(0, slash + 1), s: 'dim' },
            { t: selectedFile.path.slice(slash + 1), s: 'strong' },
          ]}
        />,
      );
      const adds =
        git.diff && git.diff.fileKey === git.selectedFileKey
          ? git.diff.additions
          : selectedFile.additions;
      const dels =
        git.diff && git.diff.fileKey === git.selectedFileKey
          ? git.diff.deletions
          : selectedFile.deletions;
      if (adds !== undefined || dels !== undefined) {
        leftNodes.push(
          <text
            key="stat"
            role="omp.app.git.stat"
            spans={[
              { t: `+${adds ?? 0}`, s: 'ins num' },
              { t: ' ' },
              { t: `−${dels ?? 0}`, s: 'del num' },
            ]}
          />,
        );
      }
      const scope =
        selectedFile.area === 'staged'
          ? { text: isZh ? '已暂存' : 'Staged', tone: 'success' as const }
          : selectedFile.area === 'unstaged'
            ? {
                text:
                  selectedFile.kind === 'untracked'
                    ? isZh
                      ? '未跟踪'
                      : 'Untracked'
                    : isZh
                      ? '未暂存'
                      : 'Unstaged',
                tone: 'warning' as const,
              }
            : { text: snap?.headCommit?.shortSha ?? (isZh ? '提交' : 'commit'), tone: 'accent' as const };
      leftNodes.push(<badge key="scope" text={scope.text} tone={scope.tone} />);
    } else {
      leftNodes.push(
        <text
          key="path"
          role="omp.app.git.path"
          spans={[{ t: snap?.branch ?? (snap ? (isZh ? '游离 HEAD' : 'detached') : 'Git'), s: 'muted' }]}
        />,
      );
    }

    const canStageSelected = selectedFile?.area === 'unstaged';
    const canUnstageSelected = selectedFile?.area === 'staged';
    const prevTitle = isZh ? '上一个文件 ([)' : 'Previous file ([)';
    const nextTitle = isZh ? '下一个文件 (])' : 'Next file (])';
    const wsTitle = git.ignoreWhitespace
      ? isZh
        ? '已忽略空格变更，点击显示全部 (b)'
        : 'Ignoring whitespace changes; show all (b)'
      : isZh
        ? '忽略空格变更 (b)'
        : 'Ignore whitespace (b)';
    const wrapTitle = isZh ? '自动换行 (w)' : 'Wrap long lines (w)';
    const refreshTitle = isZh ? '刷新仓库状态 (r)' : 'Refresh repository (r)';
    const closeTitle = isZh ? '关闭 (Esc / q)' : 'Close (Esc / q)';

    return (
      <row key="bar" role="omp.app.git.bar" justify="between" align="center">
        <row key="where" role="omp.app.git.where" gap="sm" align="center">
          {leftNodes}
        </row>
        <row key="tools" role="omp.app.git.tools" gap="sm" align="center">
          <row key="nav" gap="none" align="center">
            <button
              key="prev"
              role="omp.app.ibtn"
              variant="quiet"
              icon="chev-up"
              title={prevTitle}
              aria={prevTitle}
              actions={{ click: 'git.prev' }}
              onClick={() => callbacks.onStepFile(-1)}
            />
            <button
              key="next"
              role="omp.app.ibtn"
              variant="quiet"
              icon="chev"
              title={nextTitle}
              aria={nextTitle}
              actions={{ click: 'git.next' }}
              onClick={() => callbacks.onStepFile(1)}
            />
          </row>
          <tabs
            key="views"
            role="omp.app.seg"
            variant="segmented"
            active={git.viewMode}
            items={[
              { id: 'file', label: isZh ? '文件' : 'File' },
              { id: 'split', label: isZh ? '分栏' : 'Split' },
              { id: 'inline', label: isZh ? '内联' : 'Inline' },
            ]}
            onSelect={ev => {
              if (ev.item === 'split' || ev.item === 'inline' || ev.item === 'file') {
                callbacks.onSetViewMode(ev.item);
              }
            }}
          />
          {!isNarrow ? (
            <>
              <button
                key="whitespace"
                role={git.ignoreWhitespace ? 'omp.app.ibtn.set' : 'omp.app.ibtn'}
                variant="quiet"
                icon="type"
                title={wsTitle}
                aria={wsTitle}
                on={git.ignoreWhitespace || undefined}
                actions={{ click: 'git.whitespace' }}
                onClick={() => callbacks.onToggleIgnoreWhitespace()}
              />
              <button
                key="wrap"
                role={git.wrap ? 'omp.app.ibtn.set' : 'omp.app.ibtn'}
                variant="quiet"
                icon="corner-down-right"
                title={wrapTitle}
                aria={wrapTitle}
                on={git.wrap || undefined}
                actions={{ click: 'git.wrap' }}
                onClick={() => callbacks.onToggleWrap()}
              />
            </>
          ) : null}
          <button
            key="refresh"
            role="omp.app.ibtn"
            variant="quiet"
            icon="repeat"
            title={refreshTitle}
            aria={refreshTitle}
            actions={{ click: 'git.refresh' }}
            onClick={() => callbacks.onRefresh()}
          />
          {canStageSelected && selectedFile ? (
            <button
              key="stage-file"
              role="omp.btn"
              size="sm"
              keys={['s']}
              title={isZh ? `暂存 ${selectedFile.path}` : `Stage ${selectedFile.path}`}
              actions={{ click: 'git.stage-file' }}
              onClick={() => callbacks.onStageFile(selectedFile)}
            >
              {isZh ? '暂存文件' : 'Stage file'}
            </button>
          ) : canUnstageSelected && selectedFile ? (
            <button
              key="unstage-file"
              role="omp.btn"
              size="sm"
              keys={['s']}
              title={isZh ? `取消暂存 ${selectedFile.path}` : `Unstage ${selectedFile.path}`}
              actions={{ click: 'git.unstage-file' }}
              onClick={() => callbacks.onUnstageFile(selectedFile)}
            >
              {isZh ? '取消暂存' : 'Unstage file'}
            </button>
          ) : null}
          <button
            key="close"
            role="omp.app.ibtn"
            variant="quiet"
            icon="x"
            title={closeTitle}
            aria={closeTitle}
            actions={{ click: 'git.close' }}
            onClick={() => callbacks.onClose()}
          />
        </row>
      </row>
    );
  };

  const renderDiffBody = (): JSX.Element => {
    if (git.loading && !snap) {
      return (
        <row key="loading" role="omp.app.git.state" gap="sm" align="center">
          <spinner key="sp" style="dots" />
          <text
            key="lbl"
            spans={[{ t: isZh ? '正在加载仓库状态…' : 'Loading repository status…', s: 'muted' }]}
          />
        </row>
      );
    }
    if (git.error && !snap) {
      return (
        <col key="err" role="omp.app.git.empty" gap="xs">
          <text
            key="t"
            spans={[{ t: isZh ? '当前目录不是 Git 仓库' : 'Not a Git repository', s: 'strong' }]}
          />
          <text key="m" spans={[{ t: git.error, s: 'error' }]} wrap="word" />
        </col>
      );
    }
    if (git.diffLoading) {
      return (
        <row key="loading" role="omp.app.git.state" gap="sm" align="center">
          <spinner key="sp" style="dots" />
          <text
            key="lbl"
            spans={[
              {
                t: isZh
                  ? `正在加载 ${selectedFile?.path ?? '差异'}…`
                  : `Loading ${selectedFile?.path ?? 'diff'}…`,
                s: 'muted',
              },
            ]}
          />
        </row>
      );
    }
    if (git.diff && git.diff.kind === 'diff' && selectedFile) {
      return (
        <diff
          key={`diff-${sanitizeGitNodeKey(git.diff.fileKey, 'file')}-${git.viewMode}`}
          role="omp.app.git.diff"
          text={git.diff.unifiedDiff}
          path={git.diff.filePath}
          mode={git.viewMode === 'split' ? 'split' : 'unified'}
          wrap={git.wrap}
        />
      );
    }
    if (git.diff && git.diff.kind !== 'diff') {
      const stateTitle =
        git.diff.kind === 'binary'
          ? isZh
            ? '二进制文件'
            : 'Binary file'
          : git.diff.kind === 'tooLarge'
            ? isZh
              ? '文件过大，无法显示差异'
              : 'File too large to diff'
            : git.diff.kind === 'error'
              ? isZh
                ? '无法加载差异'
                : 'Unable to load diff'
              : isZh
                ? '无差异'
                : 'No differences';
      const stateMessage =
        git.diff.kind === 'empty' && isZh && git.ignoreWhitespace && git.diff.message === 'No non-whitespace differences.'
          ? '忽略空格后没有可见差异。'
          : git.diff.kind === 'empty' && isZh && git.diff.message === 'No textual differences.'
            ? '无文本差异。'
            : git.diff.message;
      return (
        <col key="state" role="omp.app.git.empty" gap="xs">
          <text key="t" spans={[{ t: stateTitle, s: 'strong' }]} />
          {stateMessage ? (
            <text key="m" spans={[{ t: stateMessage, s: 'muted' }]} wrap="word" />
          ) : null}
        </col>
      );
    }
    return (
      <col key="empty" role="omp.app.git.empty" gap="xs">
        <text
          key="t"
          spans={[
            {
              t: git.filterQuery.trim()
                ? isZh
                  ? '没有匹配的文件'
                  : 'No matching files'
                : snap?.clean && !snap.headCommit
                  ? isZh
                    ? '尚无提交记录'
                    : 'No commits yet'
                  : isZh
                    ? '未选择文件'
                    : 'No file selected',
              s: 'strong',
            },
          ]}
        />
        <text
          key="m"
          spans={[
            {
              t: git.filterQuery.trim()
                ? isZh
                  ? `当前过滤条件 "${git.filterQuery}" 未匹配到文件，按 Esc 清除过滤。`
                  : `No files match "${git.filterQuery}". Press Esc to clear filter.`
                : snap?.clean
                  ? isZh
                    ? '工作区干净。请在右侧选择文件查看 HEAD 提交。'
                    : 'The working tree is clean. Pick a file on the right to inspect the HEAD commit.'
                  : isZh
                    ? '请在右侧选择变更文件查看差异。'
                    : 'Pick a changed file on the right to inspect its diff.',
              s: 'muted',
            },
          ]}
        />
      </col>
    );
  };

  const renderStyleToggle = (): JSX.Element => (
    <tabs
      key="style"
      role="omp.app.seg"
      variant="segmented"
      active={git.sidebarStyle}
      items={[
        { id: 'path', label: isZh ? '路径' : 'Path' },
        { id: 'tree', label: isZh ? '目录树' : 'Tree' },
      ]}
      onSelect={ev => {
        if (ev.item === 'path' || ev.item === 'tree') {
          callbacks.onSetSidebarStyle(ev.item);
        }
      }}
    />
  );

  const renderFilterBar = (totalCount: number, matchedCount: number): JSX.Element => {
    const isFocused = git.focusedField === 'filter';
    const placeholder = isZh ? '过滤 (/): f:src/ -f:*.test.ts' : 'Filter (/): f:src/ -f:*.test.ts';
    const filterChildren = (
      <>
        <icon key="ic" name="search" tone={git.filterQuery.trim() ? 'accent' : 'muted'} />
        {isFocused ? (
          <input
            key="input"
            text={git.filterQuery}
            cursor={git.filterQuery.length}
            sendable={false}
            placeholder={placeholder}
            grow={1}
            onEdit={ev => callbacks.onFilterEdit(ev)}
            onUndo={ev => callbacks.onFilterUndo(ev)}
            onFocus={() => callbacks.onFocusField('filter')}
          />
        ) : (
          <text
            key="display"
            grow={1}
            wrap="none"
            truncate="end"
            spans={git.filterQuery.length > 0 ? [{ t: git.filterQuery }] : [{ t: placeholder, s: 'dim' }]}
          />
        )}
        {git.filterQuery.trim().length > 0 ? (
          <text
            key="match-count"
            role="omp.app.git.count"
            spans={[
              {
                t: `${matchedCount}/${totalCount}`,
                s: matchedCount > 0 ? 'accent num' : 'warning num',
              },
            ]}
          />
        ) : null}
        {git.filterQuery.length > 0 ? (
          <button
            key="clear"
            role="omp.app.ibtn"
            variant="quiet"
            icon="x"
            title={isZh ? '清除过滤 (Esc)' : 'Clear filter (Esc)'}
            aria={isZh ? '清除过滤' : 'Clear filter'}
            actions={{ click: 'git.clear-filter' }}
            onClick={() => callbacks.onClearFilter()}
          />
        ) : null}
      </>
    );

    // Focused field omits `actions`/`onClick` so Tern does not attach `.sf-act` (`align-self: flex-start`) and shrink the input
    return isFocused ? (
      <row key="filter" role="omp.app.git.field.on" gap="xs" align="center">
        {filterChildren}
      </row>
    ) : (
      <row
        key="filter"
        role="omp.app.git.field"
        gap="xs"
        align="center"
        actions={{ click: 'git.focus-filter' }}
        onClick={() => callbacks.onFocusField('filter')}
      >
        {filterChildren}
      </row>
    );
  };

  const renderSection = (
    area: 'unstaged' | 'staged',
    allFiles: readonly GitChangedFile[],
  ): JSX.Element[] => {
    const filteredFiles = filterGitFiles(allFiles, git.filterQuery);
    const hasFilter = git.filterQuery.trim().length > 0;
    const folded = Boolean(git.foldedSections[area]);
    const listPrefix = area === 'unstaged' ? GIT_LIST_UNSTAGED_PREFIX : GIT_LIST_STAGED_PREFIX;
    const sectionLabel =
      area === 'unstaged'
        ? isZh
          ? '未暂存'
          : 'Unstaged'
        : isZh
          ? '已暂存'
          : 'Staged';
    const out: JSX.Element[] = [
      <row
        key={`${area}-head`}
        role="omp.app.git.sechead"
        justify="between"
        align="center"
      >
        <row
          key="toggle"
          gap="xs"
          align="center"
          title={folded ? (isZh ? '展开分组' : 'Show section') : isZh ? '折叠分组' : 'Hide section'}
          actions={{ click: `git.fold-${area}` }}
          onClick={() => callbacks.onToggleSectionFold(area)}
        >
          <icon key="ic" name={folded ? 'chev-r' : 'chev'} />
          <text key="lbl" text={sectionLabel} />
          <text
            key="cnt"
            role="omp.app.git.count"
            spans={[
              {
                t: hasFilter ? `${filteredFiles.length}/${allFiles.length}` : String(allFiles.length),
                s: 'num',
              },
            ]}
          />
        </row>
        <row key="acts" role="omp.app.git.acts" gap="xs" align="center">
          {allFiles.length > 0 ? (
            area === 'unstaged' ? (
              <button
                key="stage-all"
                role="omp.app.qbtn"
                variant="quiet"
                size="sm"
                title={isZh ? '暂存全部更改' : 'Stage all changes'}
                actions={{ click: 'git.stage-all' }}
                onClick={() => callbacks.onStageAll()}
              >
                {isZh ? '全部暂存' : 'Stage all'}
              </button>
            ) : (
              <button
                key="unstage-all"
                role="omp.app.qbtn"
                variant="quiet"
                size="sm"
                title={isZh ? '取消暂存全部更改' : 'Unstage all changes'}
                actions={{ click: 'git.unstage-all' }}
                onClick={() => callbacks.onUnstageAll()}
              >
                {isZh ? '全部取消暂存' : 'Unstage all'}
              </button>
            )
          ) : null}
        </row>
      </row>,
    ];

    if (!folded) {
      const entries = buildGitSidebarEntries(filteredFiles, area, git.sidebarStyle, git.foldedDirs);
      out.push(
        renderFileList(
          area,
          listPrefix,
          entries,
          git.selectedFileKey,
          git.sidebarStyle,
          hasFilter
            ? isZh
              ? '无匹配文件'
              : 'No matching files'
            : area === 'unstaged'
              ? isZh
                ? '没有可暂存的更改'
                : 'Nothing to stage'
              : isZh
                ? '暂无已暂存更改'
                : 'Nothing staged yet',
          isZh,
          callbacks,
        ),
      );
    }
    return out;
  };

  const renderCommitForm = (): JSX.Element => {
    const stagedCount = snap?.staged.length ?? 0;
    const unstagedCount = snap?.unstaged.length ?? 0;
    const hasChanges = stagedCount > 0 || unstagedCount > 0 || git.commitAmend;
    const summaryTrim = git.commitSummary.trim();
    const canCommit = hasChanges && !git.busy && (summaryTrim.length > 0 || git.commitAmend);
    const charsLeft = SUMMARY_LIMIT - git.commitSummary.length;
    const commitLabel = git.busy
      ? isZh
        ? '正在提交…'
        : 'Committing…'
      : git.commitAmend
        ? isZh
          ? '修正提交'
          : 'Amend commit'
        : stagedCount > 0
          ? isZh
            ? '提交'
            : 'Commit'
          : isZh
            ? '暂存全部并提交'
            : 'Stage all & commit';

    const isSummaryFocused = git.focusedField === 'summary';
    const isBodyFocused = git.focusedField === 'description';
    const summaryPlaceholder = isZh ? '提交摘要（按 c 编辑）' : 'Summary (press c to edit)';
    const summaryEditPlaceholder = isZh ? '提交摘要' : 'Summary';
    const bodyPlaceholder = isZh ? '详细说明（可选）' : 'Description (optional)';
    const bodyFirstLine = git.commitBody.split('\n', 1)[0] ?? '';
    const bodyPreview = git.commitBody.includes('\n') ? `${bodyFirstLine} …` : bodyFirstLine;

    return (
      <col key="commit" role="omp.app.git.commit" gap="sm">
        {isSummaryFocused ? (
          <row key="summary" role="omp.app.git.summary.on" gap="sm" align="center">
            <input
              key="input"
              text={git.commitSummary}
              cursor={git.commitSummary.length}
              sendable={false}
              placeholder={summaryEditPlaceholder}
              grow={1}
              onEdit={ev => callbacks.onSummaryEdit(ev)}
              onUndo={ev => callbacks.onSummaryUndo(ev)}
              onFocus={() => callbacks.onFocusField('summary')}
            />
            <text
              key="left"
              role="omp.app.git.count"
              spans={[{ t: String(charsLeft), s: charsLeft < 0 ? 'warning num' : 'num' }]}
            />
          </row>
        ) : (
          <text
            key="summary"
            role="omp.app.git.summary"
            truncate="end"
            actions={{ click: 'git.focus-summary' }}
            onClick={() => callbacks.onFocusField('summary')}
            spans={
              git.commitSummary.length > 0
                ? [{ t: git.commitSummary }]
                : [{ t: summaryPlaceholder, s: 'dim' }]
            }
          />
        )}
        {isBodyFocused ? (
          <editor
            key="body"
            role="omp.app.git.body.on"
            text={git.commitBody}
            cursor={git.commitBody.length}
            sendable={false}
            placeholder={bodyPlaceholder}
            maxLines={5}
            onEdit={ev => callbacks.onBodyEdit(ev)}
            onUndo={ev => callbacks.onBodyUndo(ev)}
            onFocus={() => callbacks.onFocusField('description')}
          />
        ) : (
          <text
            key="body"
            role="omp.app.git.body"
            truncate="end"
            spans={
              bodyPreview.length > 0
                ? [{ t: bodyPreview }]
                : [{ t: bodyPlaceholder, s: 'dim' }]
            }
            actions={{ click: 'git.focus-body' }}
            onClick={() => callbacks.onFocusField('description')}
          />
        )}
        <row key="foot" role="omp.app.git.foot" justify="between" align="center">
          <row
            key="amend"
            role={git.commitAmend ? 'omp.app.git.toggle.set' : 'omp.app.git.toggle'}
            gap="xs"
            align="center"
            title={isZh ? '修正上一次提交 (amend)' : 'Amend the previous commit'}
            actions={{ click: 'git.amend' }}
            onClick={() => callbacks.onToggleAmend()}
          >
            <icon key="ic" name={git.commitAmend ? 'check' : 'commit'} />
            <text key="lbl" text={isZh ? '修正提交' : 'Amend'} />
          </row>
          <button
            key="commit-btn"
            role="omp.btn"
            size="sm"
            variant={canCommit ? 'primary' : undefined}
            tone={canCommit ? 'accent' : 'muted'}
            disabled={!canCommit}
            title={
              !hasChanges
                ? isZh
                  ? '没有可提交的更改'
                  : 'Nothing to commit'
                : !summaryTrim && !git.commitAmend
                  ? isZh
                    ? '请先填写提交摘要'
                    : 'Write a summary line first'
                  : stagedCount > 0
                    ? isZh
                      ? '提交已暂存更改'
                      : 'Commit staged changes'
                    : isZh
                      ? '暂存全部更改并提交'
                      : 'Stage all changes and commit'
            }
            actions={{ click: 'git.commit' }}
            onClick={() => {
              if (canCommit) callbacks.onCommit();
            }}
          >
            {commitLabel}
          </button>
        </row>
      </col>
    );
  };

  const renderSidebar = (): JSX.Element => {
    if (!snap) {
      return (
        <col key="side" role="omp.app.git.side" gap="sm">
          <text
            key="empty"
            role="omp.app.git.empty"
            spans={[
              {
                t: git.loading ? tr('common.loading') : isZh ? '暂无仓库数据' : 'No repository data',
                s: 'muted',
              },
            ]}
          />
        </col>
      );
    }

    if (snap.clean) {
      const head = snap.headCommit;
      if (!head) {
        return (
          <col key="side" role="omp.app.git.side" gap="sm">
            <text
              key="empty"
              role="omp.app.git.empty"
              spans={[{ t: isZh ? '尚无提交记录' : 'No commits yet', s: 'muted' }]}
            />
          </col>
        );
      }

      const initials =
        head.authorName
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map(w => w[0]!.toUpperCase())
          .join('') || '?';
      const parsedDate = head.authorDate ? new Date(head.authorDate) : null;
      const kvItems: Array<{ k: string; v: string | SpanData[] }> = [];
      if (snap.branch) {
        kvItems.push({ k: isZh ? '分支' : 'branch', v: [{ t: snap.branch, s: 'mono accent' }] });
      }
      if (parsedDate && !Number.isNaN(parsedDate.getTime())) {
        kvItems.push({ k: isZh ? '提交时间' : 'authored', v: parsedDate.toLocaleString() });
      }
      if (head.parents.length > 0) {
        kvItems.push({
          k: isZh ? '父提交' : head.parents.length === 1 ? 'parent' : 'parents',
          v: [{ t: head.parents.map(p => p.slice(0, 8)).join(' '), s: 'mono accent' }],
        });
      }

      const totalAdd = head.files.reduce((sum, f) => sum + (f.additions ?? 0), 0);
      const totalDel = head.files.reduce((sum, f) => sum + (f.deletions ?? 0), 0);
      const filteredHeadFiles = filterGitFiles(head.files, git.filterQuery);
      const entries = buildGitSidebarEntries(
        filteredHeadFiles,
        'commit',
        git.sidebarStyle,
        git.foldedDirs,
      );

      return (
        <col key="side" role="omp.app.git.side" gap="sm">
          <col key="head" role="omp.app.git.commit-info" gap="sm">
            <text
              key="subject"
              role="omp.app.git.subject"
              wrap="word"
              spans={[
                { t: head.subject || (isZh ? '（无提交标题）' : '(no subject)'), s: 'strong' },
              ]}
            />
            {head.body.trim().length > 0 ? (
              <text
                key="message"
                role="omp.app.git.message"
                wrap="word"
                lines={6}
                text={head.body.trim()}
              />
            ) : null}
            <row key="author" role="omp.app.git.author" gap="sm" align="center">
              <text key="avatar" role="omp.app.git.avatar" text={initials} title={head.authorEmail} />
              <col key="who" gap="none">
                <text
                  key="name"
                  truncate="end"
                  spans={[
                    { t: head.authorName || (isZh ? '未知作者' : 'Unknown'), s: 'strong' },
                  ]}
                />
                {head.authorEmail ? (
                  <text key="email" truncate="end" spans={[{ t: head.authorEmail, s: 'dim' }]} />
                ) : null}
              </col>
            </row>
            {kvItems.length > 0 ? <kv key="meta" items={kvItems} layout="grid" /> : null}
          </col>
          {renderFilterBar(head.files.length, filteredHeadFiles.length)}
          <row key="files-head" role="omp.app.git.head" justify="between" align="center">
            <text
              key="summary"
              spans={[
                {
                  t: isZh
                    ? `${head.files.length} 个文件`
                    : `${head.files.length} file${head.files.length === 1 ? '' : 's'}`,
                  s: 'strong',
                },
                { t: '  ' },
                { t: `+${totalAdd}`, s: 'ins num' },
                { t: ' ' },
                { t: `−${totalDel}`, s: 'del num' },
                { t: `  ${head.shortSha}`, s: 'dim mono' },
              ]}
            />
            {renderStyleToggle()}
          </row>
          <col key="commit-wrap" role="omp.app.git.changes" gap="xs">
            {renderFileList(
              'commit-files',
              GIT_LIST_COMMIT_PREFIX,
              entries,
              git.selectedFileKey,
              git.sidebarStyle,
              git.filterQuery.trim()
                ? isZh
                  ? '无匹配文件'
                  : 'No matching files'
                : isZh
                  ? 'HEAD 提交中没有变更文件'
                  : 'No files in HEAD commit',
              isZh,
              callbacks,
            )}
          </col>
        </col>
      );
    }

    const totalChanges = snap.unstaged.length + snap.staged.length;
    const matchedChanges =
      filterGitFiles(snap.unstaged, git.filterQuery).length +
      filterGitFiles(snap.staged, git.filterQuery).length;
    return (
      <col key="side" role="omp.app.git.side" gap="sm">
        <row key="head" role="omp.app.git.head" justify="between" align="center">
          <row key="title" role="omp.app.git.title" gap="xs" align="center">
            <text
              key="cnt"
              spans={[
                {
                  t: isZh
                    ? `${totalChanges} 项更改`
                    : `${totalChanges} change${totalChanges === 1 ? '' : 's'}`,
                  s: 'strong',
                },
              ]}
            />
            {snap.branch ? (
              <text key="on" spans={[{ t: isZh ? '位于' : 'on', s: 'muted' }]} />
            ) : null}
            {snap.branch ? (
              <text
                key="branch"
                role="omp.app.git.branch"
                truncate="middle"
                spans={[{ t: snap.branch, s: 'mono' }]}
              />
            ) : null}
          </row>
          {renderStyleToggle()}
        </row>
        {renderFilterBar(totalChanges, matchedChanges)}
        <col key="changes" role="omp.app.git.changes" gap="sm">
          {renderSection('unstaged', snap.unstaged)}
          {renderSection('staged', snap.staged)}
        </col>
        {renderCommitForm()}
      </col>
    );
  };

  const isNarrow = terminalCols !== undefined && terminalCols < GIT_NARROW_MAX_COLS;
  const appChildren = (
    <>
      <col key="main" role="omp.app.git.main">
        {renderToolbar(isNarrow)}
        {git.statusMessage ? (
          <text
            key="status"
            role="omp.app.status"
            truncate="end"
            spans={[
              {
                t: git.statusMessage.text,
                s: git.statusMessage.tone,
              },
            ]}
          />
        ) : null}
        {renderDiffBody()}
      </col>
      {renderSidebar()}
    </>
  );

  return (
    <overlay
      key="git"
      anchor="center"
      size="full"
      modal
      role="oma.overlay.git"
    >
      {isNarrow ? (
        <col key="app" role="omp.app.git-narrow">
          {appChildren}
        </col>
      ) : (
        <row key="app" role="omp.app.git">
          {appChildren}
        </row>
      )}
    </overlay>
  );
}
