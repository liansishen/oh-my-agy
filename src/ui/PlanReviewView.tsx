import type { EditEvent, JSX, MenuEntry, SpanData, UndoEvent } from '@stencil-hq/tern';
import { createTranslator, type SupportedLocale } from '../i18n';
import {
  countPlanReviewComments,
  getPlanReviewDocComments,
  getPlanReviewDocJump,
  getPlanReviewDocText,
  getPlanReviewTitle,
  hasPlanReviewFeedback,
  isPlanReviewSidebarShown,
  type PlanReviewChoice,
  type PlanReviewOverlayState,
} from '../state/plan_review';
import { PLAN_REVIEW_TOC_PREFIX } from '../state/store';

export interface PlanReviewModelOption {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
}

export interface PlanReviewCallbacks {
  readonly onDocChange: (text: string) => void;
  readonly onAddComment: (quote: string, at: number, note: string) => void;
  readonly onUpdateComment: (commentId: string, note: string) => void;
  readonly onRemoveComment: (commentId: string) => void;
  readonly onDocEditingChange: (on: boolean) => void;
  readonly onSelectToc: (itemId: string) => void;
  readonly onSwitchArtifact: (artifactPath: string) => void;
  readonly onApprove: (choiceId: string) => void;
  readonly onRefine: () => void;
  readonly onSelectModel: (modelId: string) => void;
  readonly onSelectEffortLevel?: (level: string) => void;
  readonly onOpenSave: () => void;
  readonly onSaveEdit: (ev: EditEvent) => void;
  readonly onSaveUndo: (ev: UndoEvent) => void;
  readonly onConfirmSave: () => void;
  readonly onCancelSave: () => void;
  readonly onCancel: () => void;
}

export interface PlanReviewViewProps {
  readonly locale?: SupportedLocale;
  readonly planReview: PlanReviewOverlayState;
  readonly approvalChoices: readonly PlanReviewChoice[];
  readonly modelOptions: readonly PlanReviewModelOption[];
  readonly effortLevels?: readonly string[];
  readonly selectedEffortLevel?: string;
  readonly supportsDoc: boolean;
  readonly callbacks: PlanReviewCallbacks;
}

function renderHint(keys: readonly (readonly string[])[], label: string, key: string): JSX.Element {
  return (
    <row key={key} gap="xs" align="center">
      {keys.map((chord, idx) => (
        <kbd key={`${key}-k-${idx}`} keys={[...chord]} />
      ))}
      <text spans={[{ s: 'muted', t: label }]} />
    </row>
  );
}

export function PlanReviewView(props: PlanReviewViewProps): JSX.Element {
  const { locale = 'en', planReview, approvalChoices, modelOptions, supportsDoc, callbacks } = props;
  const isZh = locale === 'zh-CN';
  const tr = createTranslator(locale);
  const title = getPlanReviewTitle(planReview);
  const commentCount = countPlanReviewComments(planReview);
  const sidebarShown = isPlanReviewSidebarShown(planReview);
  const hasFeedback = hasPlanReviewFeedback(planReview);
  const docText = getPlanReviewDocText(planReview);
  const docComments = getPlanReviewDocComments(planReview);
  const docJump = getPlanReviewDocJump(planReview);

  const metaParts: string[] = [planReview.artifactName];
  if (planReview.edited) metaParts.push(isZh ? '已编辑' : 'edited');
  if (commentCount > 0) {
    metaParts.push(
      isZh ? `${commentCount} 条批注` : `${commentCount} comment${commentCount === 1 ? '' : 's'}`,
    );
  }
  const headMeta: readonly SpanData[] = [{ s: 'muted', t: metaParts.join(' · ') }];

  const docColumn: JSX.Element = (
    <col key="body" role="omp.plan.body" grow={1}>
      {supportsDoc ? (
        <doc
          key="doc"
          role="omp.plan.doc"
          text={docText}
          edit={!planReview.committed}
          comment={!planReview.committed}
          comments={docComments}
          {...(docJump ? { jump: docJump } : {})}
          onChange={ev => {
            if (typeof ev.text === 'string') {
              callbacks.onDocChange(ev.text);
            }
          }}
          onComment={ev => {
            if (ev.comment) {
              callbacks.onUpdateComment(ev.comment, ev.note);
            } else if (ev.quote) {
              callbacks.onAddComment(ev.quote, ev.at ?? 0, ev.note);
            }
          }}
          onUncomment={ev => {
            callbacks.onRemoveComment(ev.comment);
          }}
          onEditing={ev => {
            callbacks.onDocEditingChange(ev.on);
          }}
        />
      ) : (
        <md key="doc" role="omp.plan.doc" text={docText} />
      )}
    </col>
  );

  const activeSectionIdx = planReview.toc[planReview.tocCursor];
  const selectedTocId =
    activeSectionIdx === undefined ? undefined : `${PLAN_REVIEW_TOC_PREFIX}h${activeSectionIdx}`;

  const tocList: JSX.Element = (
    <list
      key="toc"
      role="omp.plan.toc"
      actions={{ click: 'select', dblclick: 'activate' }}
      selected={selectedTocId}
      onSelect={ev => callbacks.onSelectToc(ev.item)}
      onActivate={ev => callbacks.onSelectToc(ev.item)}
    >
      {planReview.toc.map(sectionIdx => {
        const section = planReview.sections[sectionIdx]!;
        const count = section.annotations.length;
        return (
          <item
            key={`h${sectionIdx}`}
            label={section.title || '(untitled)'}
            value={count > 0 ? [{ s: 'warning', t: `✎${count}` }] : undefined}
            role={`omp.plan.toc.depth${section.level - planReview.tocBaseLevel}`}
          />
        );
      })}
    </list>
  );

  const primaryChoice = approvalChoices[0];
  const canApprove = planReview.kind === 'plan_review' && primaryChoice !== undefined;
  const activeModel =
    modelOptions.find(m => m.id === planReview.selectedModelId) ?? modelOptions[0];

  const approveMenuItems: MenuEntry[] = approvalChoices.map(choice => ({
    id: choice.id,
    label: choice.label,
    ...(choice.detail ? { detail: choice.detail } : {}),
  }));
  const approveMenuHandlers = Object.fromEntries(
    approvalChoices.map(choice => [choice.id, () => callbacks.onApprove(choice.id)]),
  );

  const modelMenuItems: MenuEntry[] = modelOptions.map(m => ({
    id: `model:${m.id}`,
    label: m.label,
    ...(m.detail ? { detail: m.detail } : {}),
    radio: 'plan-model',
    checked: activeModel ? m.id === activeModel.id : false,
  }));
  const modelMenuHandlers = Object.fromEntries(
    modelOptions.map(m => [`model:${m.id}`, () => callbacks.onSelectModel(m.id)]),
  );

  const footerElements: JSX.Element[] = [];

  if (planReview.committed) {
    footerElements.push(
      <spinner
        key="submitting"
        label={[
          {
            s: 'accent strong',
            t: planReview.committedLabel
              ? isZh
                ? `${planReview.committedLabel} — 提交中…`
                : `${planReview.committedLabel} — submitting…`
              : tr('plan.submitting'),
          },
        ]}
      />,
      <text
        key="submittingHint"
        wrap="word"
        spans={[{ s: 'muted', t: tr('plan.applying') }]}
      />,
    );
  } else if (planReview.saving !== null) {
    footerElements.push(
      <row key="save" gap="sm" align="center">
        <text spans={[{ s: 'muted', t: tr('plan.saveTo') }]} />
        <input
          key="input"
          text={planReview.saving.pathDraft}
          placeholder="docs/plan.md"
          onEdit={callbacks.onSaveEdit}
          onUndo={callbacks.onSaveUndo}
        />
        <button
          key="confirm"
          text={tr('common.save')}
          variant="primary"
          keys={['enter']}
          onClick={callbacks.onConfirmSave}
        />
        <button key="back" text={tr('common.back')} keys={['esc']} onClick={callbacks.onCancelSave} />
      </row>,
    );
    if (planReview.saving.error) {
      footerElements.push(
        <text key="saveError" spans={[{ s: 'error', t: planReview.saving.error }]} />,
      );
    }
  } else {
    if (planReview.statusMessage) {
      footerElements.push(
        <text
          key="statusMsg"
          wrap="word"
          spans={[{ s: 'success', t: planReview.statusMessage }]}
        />,
      );
    }
    footerElements.push(
      <row key="dock" role="omp.plan.dock" gap="sm" align="center">
        <row key="options" role="omp.plan.options" gap="sm" align="center">
          {(canApprove || hasFeedback) && (
            <buttons key="approve" role="omp.plan.approve" variant="split">
              <button
                key="main"
                text={hasFeedback ? tr('plan.refine') : tr('plan.approve')}
                variant="primary"
                keys={['enter']}
                onClick={() => {
                  if (hasFeedback) {
                    callbacks.onRefine();
                  } else if (primaryChoice) {
                    callbacks.onApprove(primaryChoice.id);
                  }
                }}
              />
              {canApprove && (
                <menu
                  key="more"
                  trigger="primary"
                  icon="chev"
                  title={isZh ? '批准选项' : 'Approve options'}
                  align="start"
                  items={approveMenuItems}
                  onAction={approveMenuHandlers}
                />
              )}
            </buttons>
          )}
          {planReview.kind === 'plan_review' && modelOptions.length >= 2 && activeModel && (
            <menu
              key="model"
              role="omp.plan.model"
              text={activeModel.label}
              caret
              title={isZh ? '执行该计划的模型' : 'Model that executes the plan'}
              items={modelMenuItems}
              onAction={modelMenuHandlers}
            />
          )}
          {planReview.kind === 'plan_review' &&
          props.effortLevels &&
          props.effortLevels.length > 1 ? (
            <row key="effort" gap="xs" align="center">
              <slider
                key="slider"
                role="omp.plan.slider"
                input={true}
                min={0}
                max={props.effortLevels.length - 1}
                step={1}
                value={Math.max(
                  0,
                  props.effortLevels.indexOf(props.selectedEffortLevel ?? props.effortLevels[0]!)
                )}
                onInput={ev => {
                  if (typeof ev.value === 'number' && props.effortLevels) {
                    const nextLevel = props.effortLevels[Math.round(ev.value)];
                    if (nextLevel) callbacks.onSelectEffortLevel?.(nextLevel);
                  }
                }}
                onChange={ev => {
                  if (typeof ev.value === 'number' && props.effortLevels) {
                    const nextLevel = props.effortLevels[Math.round(ev.value)];
                    if (nextLevel) callbacks.onSelectEffortLevel?.(nextLevel);
                  }
                }}
              />
              <text
                key="label"
                spans={[{ t: props.selectedEffortLevel ?? props.effortLevels[0]!, s: 'muted mono' }]}
                wrap="none"
              />
            </row>
          ) : null}
        </row>
        <spacer grow={1} />
        <row key="tools" role="omp.plan.tools" gap="xs" align="center">
          <button key="save" role="omp.btn" text={tr('common.save')} onClick={callbacks.onOpenSave} />
          <button
            key="cancel"
            role="omp.btn"
            text={planReview.kind === 'plan_review' ? tr('common.cancel') : tr('common.close')}
            keys={['esc']}
            onClick={callbacks.onCancel}
          />
        </row>
      </row>,
    );

    const hintNodes: JSX.Element[] = [];
    if (planReview.kind === 'plan_review' && modelOptions.length >= 2) {
      hintNodes.push(renderHint([['left'], ['right']], isZh ? '切换模型' : 'model', 'model'));
    }
    if (sidebarShown) {
      hintNodes.push(renderHint([['up'], ['down']], isZh ? '章节' : 'section', 'section'));
      hintNodes.push(renderHint([['d']], isZh ? '删除章节' : 'delete section', 'delete'));
    }
    if (planReview.undoStack.length > 0) {
      hintNodes.push(renderHint([['u']], isZh ? '撤销' : 'undo', 'undo'));
    }
    if (supportsDoc) {
      hintNodes.push(
        renderHint([], isZh ? '双击编辑' : 'double-click to edit', 'docEditHint'),
        renderHint([], isZh ? '选中文本可批注' : 'select text to comment', 'docCommentHint'),
      );
    }
    if (hintNodes.length > 0) {
      footerElements.push(
        <row key="hints" role="omp.overlay.hints" gap="md" wrap>
          {hintNodes}
        </row>,
      );
    }
  }

  const noteItems = planReview.sections.flatMap(section =>
    section.annotations.map(note => ({
      sectionTitle: section.title || '(untitled)',
      text: note.quote ? `"${note.quote}" — ${note.note}` : note.note,
    }))
  );

  return (
    <overlay
      key="planReview"
      role="omp.overlay.planReview"
      size="lg"
      anchor="center"
      modal
      lightDismiss={false}
      head={title}
      meta={headMeta}
    >
      {planReview.artifacts.length > 1 && (
        <tabs
          key="artifacts"
          variant="segmented"
          active={planReview.artifactPath}
          items={planReview.artifacts.map(art => ({
            id: art.path,
            label: art.name,
          }))}
          onSelect={ev => callbacks.onSwitchArtifact(ev.item)}
        />
      )}
      <col key="root" gap="md">
        {sidebarShown ? (
          <row key="split" gap="lg">
            {tocList}
            {docColumn}
          </row>
        ) : (
          docColumn
        )}
        {noteItems.length > 0 ? (
          <col key="feedback" role="omp.plan.feedback" gap="xs">
            {noteItems.map((entry, idx) => (
              <text
                key={`note-${idx}`}
                role="omp.plan.note"
                spans={[
                  { t: `${entry.sectionTitle}: `, s: 'strong muted' },
                  { t: entry.text, s: 'warning' },
                ]}
                wrap="word"
              />
            ))}
          </col>
        ) : null}
        {footerElements}
      </col>
    </overlay>
  );
}
