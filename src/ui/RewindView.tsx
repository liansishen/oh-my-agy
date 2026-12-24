import type { EditEvent, JSX, UndoEvent } from '@stencil-hq/tern';
import type { SupportedLocale } from '../i18n';
import type { RewindOverlayState } from '../state/store';
import type { TranscriptTurn } from '../state/transcript';

export interface RewindCallbacks {
  readonly onPick: (turnIndex: number) => void;
  readonly onConfirm: (turnIndex: number) => void;
  readonly onCancel: () => void;
  readonly onFilterEdit?: (ev: EditEvent) => void;
  readonly onFilterUndo?: (ev: UndoEvent) => void;
}

export interface RewindViewProps {
  readonly locale?: SupportedLocale;
  readonly turns: readonly TranscriptTurn[];
  readonly rewind: RewindOverlayState;
  readonly callbacks: RewindCallbacks;
}

export function buildRewindView(props: RewindViewProps): {
  readonly main: JSX.Element;
  readonly dock: JSX.Element;
} {
  const { locale = 'en', turns, rewind, callbacks } = props;
  const isZh = locale === 'zh-CN';
  const query = rewind.query.trim().toLowerCase();
  const promptTurns = turns.filter(t => {
    if (!t.user) return false;
    if (!query) return true;
    return (
      t.user.text.toLowerCase().includes(query) ||
      t.assistantText.toLowerCase().includes(query)
    );
  });

  const safeCursor =
    promptTurns.length === 0
      ? 0
      : Math.max(0, Math.min(promptTurns.length - 1, rewind.cursor));
  const pickedTurn = promptTurns[safeCursor];
  const positionText =
    promptTurns.length === 0 ? 'no matches' : `${safeCursor + 1}/${promptTurns.length}`;

  const mainChildren: JSX.Element[] = [];
  if (promptTurns.length === 0) {
    mainChildren.push(
      <text
        key="empty"
        role="omp.rewind.empty"
        spans={[{ t: isZh ? '没有匹配的对话轮次' : 'No matching turns', s: 'muted' }]}
      />
    );
  } else {
    promptTurns.forEach((turn, idx) => {
      const isPicked = idx === safeCursor;
      const preview = (turn.user?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (turn.branched) {
        mainChildren.push(
          <text
            key={`fork-${turn.index}`}
            role="omp.rewind.fork"
            spans={[{ t: '⑂', s: 'accent' }]}
            wrap="none"
          />
        );
        mainChildren.push(
          <row
            key={`strip-${turn.index}`}
            role="omp.rewind.strip"
            gap="sm"
            align="start"
            mark={isPicked ? 'pick' : undefined}
            actions={{ click: 'rewind-pick' }}
            onAction={{ 'rewind-pick': () => callbacks.onPick(idx) }}
          >
            <col key={`branch-${turn.index}`} role="omp.rewind.branch" gap="xs">
              <text
                key="head"
                role="omp.rewind.branch.head"
                spans={[
                  { t: `⑂ ${rewind.branchIndex + 1}/1`, s: 'accent mono' },
                  { t: ' · current', s: 'muted' },
                ]}
              />
              <md key="body" text={preview || '(empty prompt)'} />
            </col>
          </row>
        );
        return;
      }

      mainChildren.push(
        <card
          key={`t-${turn.index}`}
          role="omp.user"
          chatPart="prompt"
          at={turn.user?.createdAt || turn.startedAt}
          mark={isPicked ? 'pick' : undefined}
          actions={{ click: 'rewind-pick' }}
          onAction={{ 'rewind-pick': () => callbacks.onPick(idx) }}
        >
          <text
            key="prompt"
            text={preview || '(empty prompt)'}
            wrap="word"
            tone={isPicked ? 'accent' : undefined}
          />
          {isPicked ? (
            <text
              key="here"
              role="omp.rewind.here"
              spans={[{ t: isZh ? '↺ 回退到此轮' : '↺ Rewind here', s: 'accent strong' }]}
            />
          ) : null}
        </card>
      );
    });
  }

  const main = <col role="omp.transcript">{mainChildren}</col>;

  const dock = (
    <row key="bar" role="omp.rewind.bar" gap="sm" align="center">
      <text key="title" spans={[{ t: isZh ? '回退' : 'Rewind', s: 'strong' }]} wrap="none" />
      <text key="pos" spans={[{ t: positionText, s: 'muted mono' }]} wrap="none" />
      {rewind.filterOpen ? (
        <input
          key="filter"
          text={rewind.query}
          placeholder={isZh ? '筛选提问…' : 'Filter prompts…'}
          onEdit={ev => callbacks.onFilterEdit?.(ev)}
          onUndo={ev => callbacks.onFilterUndo?.(ev)}
        />
      ) : null}
      <spacer key="fill" grow={1} />
      <row key="actions" role="omp.actions" gap="xs" align="center">
        <button
          key="cancel"
          role="omp.btn"
          size="sm"
          keys={['escape']}
          text={isZh ? '取消' : 'Cancel'}
          onClick={() => callbacks.onCancel()}
        />
        <button
          key="rewind"
          role="omp.btn"
          size="sm"
          variant="primary"
          keys={['enter']}
          disabled={pickedTurn === undefined}
          text={isZh ? '回退到这里' : 'Rewind here'}
          onClick={() => {
            if (pickedTurn) callbacks.onConfirm(pickedTurn.index);
          }}
        />
      </row>
    </row>
  );

  return { main, dock };
}
