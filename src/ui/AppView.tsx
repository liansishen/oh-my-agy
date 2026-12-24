import type { JSX, ViewInput } from '@stencil-hq/tern';
import type { SlashCommandDef } from '../commands/registry';
import { DEFAULT_CONFIG, type OmaConfig } from '../config/config';
import type { DraftState } from '../editor/draft';
import type { AppState } from '../state/store';
import { buildPlanReviewChoices } from '../state/plan_review';
import type { TrafficEntry } from '../state/traffic';
import type {
  BackgroundJobsSnapshot,
  CompactionStatusSummary,
  PlanState,
  TranscriptTurn,
} from '../state/transcript';
import { ComposerView, type ComposerCallbacks } from './ComposerView';
import { deriveCompactionSummaryFromTurns } from './context_meter';
import { GitOverlayView, type GitOverlayCallbacks } from './GitOverlayView';
import { InfoOverlayView, type InfoOverlayCallbacks } from './InfoOverlayView';
import { HelpOverlayView, PickerView, type PickerCallbacks } from './PickerView';
import {
  PlanReviewView,
  type PlanReviewCallbacks,
  type PlanReviewModelOption,
} from './PlanReviewView';
import { PopupView, type PopupCallbacks } from './PopupView';
import { SettingsView, type SettingsCallbacks } from './SettingsView';
import { SwarmBoardView, type SwarmBoardCallbacks } from './SwarmBoardView';
import { TranscriptView, type TranscriptCallbacks } from './TranscriptView';
import { TapeOverlayView } from './TrayView';

export interface AppViewCallbacks {
  readonly transcript: TranscriptCallbacks;
  readonly composer: ComposerCallbacks;
  readonly popup: PopupCallbacks;
  readonly picker: PickerCallbacks;
  readonly planReview?: PlanReviewCallbacks;
  readonly swarm?: SwarmBoardCallbacks;
  readonly git?: GitOverlayCallbacks;
  readonly settings?: SettingsCallbacks;
  readonly info?: InfoOverlayCallbacks;
}

export interface AppViewProps {
  readonly state: AppState;
  readonly draft: DraftState;
  readonly turns: readonly TranscriptTurn[];
  readonly transcriptTurns?: readonly TranscriptTurn[];
  readonly plan: PlanState | null;
  readonly todoExpanded?: boolean;
  readonly todoHudDismissed?: boolean;
  readonly jobs?: BackgroundJobsSnapshot;
  readonly version: string;
  readonly commands: readonly SlashCommandDef[];
  readonly trafficEntries: readonly TrafficEntry[];
  readonly toolPreviewLines: number;
  readonly evictedNodeIds?: ReadonlySet<string>;
  readonly hiddenCompactedTurnCount?: number;
  readonly totalCompactedTurnCount?: number;
  readonly hasCompactedHistory?: boolean;
  readonly compactedHistoryExpanded?: boolean;
  readonly config?: OmaConfig;
  readonly configPath?: string;
  readonly agySettingsPath?: string;
  readonly workingStartedAt?: number;
  readonly hasPendingApproval?: boolean;
  readonly compactionSummary?: CompactionStatusSummary;
  readonly supportsDoc?: boolean;
  readonly now?: number;
  readonly callbacks: AppViewCallbacks;
}

const NOOP_SETTINGS_CALLBACKS: SettingsCallbacks = {
  onPageChange: () => {},
  onChange: () => {},
  onSelect: () => {},
  onActivate: () => {},
  onAction: () => {},
  onClose: () => {},
};

const NOOP_INFO_CALLBACKS: InfoOverlayCallbacks = {
  onClose: () => {},
};

const NOOP_PLAN_REVIEW_CALLBACKS: PlanReviewCallbacks = {
  onDocChange: () => {},
  onAddComment: () => {},
  onUpdateComment: () => {},
  onRemoveComment: () => {},
  onDocEditingChange: () => {},
  onSelectToc: () => {},
  onSwitchArtifact: () => {},
  onApprove: () => {},
  onRefine: () => {},
  onSelectModel: () => {},
  onOpenSave: () => {},
  onSaveEdit: () => {},
  onSaveUndo: () => {},
  onConfirmSave: () => {},
  onCancelSave: () => {},
  onCancel: () => {},
};

const NOOP_SWARM_CALLBACKS: SwarmBoardCallbacks = {
  onClose: () => {},
  onRefresh: () => {},
  onToggleFollow: () => {},
  onToggleAgentFilter: () => {},
  onSelectPost: () => {},
};

const NOOP_GIT_CALLBACKS: GitOverlayCallbacks = {
  onClose: () => {},
  onRefresh: () => {},
  onSelectFile: () => {},
  onStepFile: () => {},
  onSetViewMode: () => {},
  onToggleWrap: () => {},
  onToggleIgnoreWhitespace: () => {},
  onSetSidebarStyle: () => {},
  onToggleSectionFold: () => {},
  onToggleDirFold: () => {},
  onStageFile: () => {},
  onUnstageFile: () => {},
  onStageAll: () => {},
  onUnstageAll: () => {},
  onFocusField: () => {},
  onFilterEdit: () => {},
  onFilterUndo: () => {},
  onClearFilter: () => {},
  onSummaryEdit: () => {},
  onSummaryUndo: () => {},
  onBodyEdit: () => {},
  onBodyUndo: () => {},
  onToggleAmend: () => {},
  onCommit: () => {},
};

/**
 * Top-level view composer returning `{ main, dock, layer }` for `surface.render(...)`,
 * aligned 1:1 with `omp`'s `omp.session` surface structure.
 *
 * Layer composition & priority:
 * 1. Modal `<picker>` mounted directly under `layer` root (never inside `<overlay>`):
 *    `/model`, `/resume`, `/mcp`, `/plugins`, `/skills`, `/agents`, `/thought`, `/mode`, `/log`.
 * 2. Dedicated native `agy`-style Swarm Board modal `<overlay key="swarm">` (`Alt+S`, `/swarm board`,
 *    or clicking the pixel bee HUD capsule button).
 * 3. Info modal overlays: `/status`, `/context`, `/usage`, `/jobs`, `/logout` confirmation.
 * 4. `/help` modal `<overlay anchor="center" modal role="omp.overlay.hotkeys">`.
 * 5. `/settings` `<prefs>`: when `state.supportsAside === true`, mounted directly under
 *    `layer` root (never inside `<overlay>`) so Tern docks it as a right-side aside sheet
 *    that coexists with the chat & composer completion popup; otherwise wrapped in a modal `<overlay>`.
 * 6. Caret completion popup `<overlay key="complete" anchor={{ caret: EDITOR_NODE_ID }} role="omp.autocomplete">`.
 * `<toast>` renders independently alongside any layer element.
 */
export function buildAppView(props: AppViewProps): ViewInput {
  const {
    state,
    draft,
    turns,
    transcriptTurns,
    plan,
    todoExpanded,
    todoHudDismissed,
    jobs,
    version,
    commands,
    trafficEntries,
    toolPreviewLines,
    evictedNodeIds,
    hiddenCompactedTurnCount,
    totalCompactedTurnCount,
    hasCompactedHistory,
    compactedHistoryExpanded,
    config,
    configPath,
    agySettingsPath,
    workingStartedAt,
    hasPendingApproval,
    compactionSummary,
    supportsDoc,
    now,
    callbacks,
  } = props;

  const resolvedCompactionSummary =
    compactionSummary ?? deriveCompactionSummaryFromTurns(turns);

  const main: JSX.Element = (
    <TranscriptView
      state={state}
      turns={state.focusedSubagent ? state.focusedSubagent.turns : (transcriptTurns ?? turns)}
      version={version}
      toolPreviewLines={toolPreviewLines}
      evictedNodeIds={state.focusedSubagent ? undefined : evictedNodeIds}
      hiddenCompactedTurnCount={state.focusedSubagent ? 0 : hiddenCompactedTurnCount}
      totalCompactedTurnCount={state.focusedSubagent ? 0 : totalCompactedTurnCount}
      hasCompactedHistory={state.focusedSubagent ? false : hasCompactedHistory}
      compactedHistoryExpanded={state.focusedSubagent ? false : compactedHistoryExpanded}
      readOnlySubagent={Boolean(state.focusedSubagent)}
      now={now}
      callbacks={callbacks.transcript}
    />
  );

  const dock: JSX.Element = (
    <ComposerView
      state={state}
      draft={draft}
      plan={plan}
      todoExpanded={todoExpanded}
      todoHudDismissed={todoHudDismissed}
      jobs={jobs}
      tray={state.traySnapshot}
      activeTurn={turns[turns.length - 1]}
      compactionSummary={resolvedCompactionSummary}
      hasTurns={turns.length > 0}
      commands={commands}
      workingStartedAt={workingStartedAt}
      hasPendingApproval={hasPendingApproval}
      now={now}
      callbacks={callbacks.composer}
    />
  );

  const layerChildren: Array<JSX.Element | null> = [];
  const hasBlockingModal = Boolean(
    state.picker ||
      state.planReview ||
      state.tapeOpen ||
      state.swarmBoardOpen ||
      state.gitOverlay ||
      state.infoOverlay ||
      state.helpOpen
  );

  if (state.picker) {
    layerChildren.push(
      <PickerView
        state={state}
        picker={state.picker}
        trafficEntries={trafficEntries}
        callbacks={callbacks.picker}
        nowMs={now}
      />
    );
  } else if (state.planReview) {
    const approvalChoices = buildPlanReviewChoices(
      state.controls.availableModes,
      state.planReview.returnModeId,
    );
    const modelOptions: PlanReviewModelOption[] = state.controls.availableModels.map(m => ({
      id: m.value,
      label: m.name,
      ...(m.description ? { detail: m.description } : {}),
    }));
    layerChildren.push(
      <PlanReviewView
        locale={state.locale}
        planReview={state.planReview}
        approvalChoices={approvalChoices}
        modelOptions={modelOptions}
        effortLevels={
          state.controls.availableThoughtLevels.length > 0
            ? state.controls.availableThoughtLevels.map(c => c.value)
            : undefined
        }
        selectedEffortLevel={state.controls.currentThoughtLevel ?? undefined}
        supportsDoc={supportsDoc ?? true}
        callbacks={callbacks.planReview ?? NOOP_PLAN_REVIEW_CALLBACKS}
      />
    );
  } else if (state.tapeOpen && state.tapeView) {
    layerChildren.push(
      <TapeOverlayView
        view={state.tapeView}
        onAction={(act, ref) => callbacks.composer.onTrayAction?.(act, ref)}
      />
    );
  } else if (state.swarmBoardOpen) {
    layerChildren.push(
      <SwarmBoardView
        state={state}
        now={now}
        callbacks={callbacks.swarm ?? NOOP_SWARM_CALLBACKS}
      />
    );
  } else if (state.gitOverlay) {
    layerChildren.push(
      <GitOverlayView
        locale={state.locale}
        git={state.gitOverlay}
        terminalCols={state.terminalCols}
        callbacks={callbacks.git ?? NOOP_GIT_CALLBACKS}
      />
    );
  } else if (state.infoOverlay) {
    layerChildren.push(
      <InfoOverlayView
        state={state}
        info={state.infoOverlay}
        turns={turns}
        jobs={jobs}
        compactionSummary={resolvedCompactionSummary}
        now={now}
        version={version}
        configPath={configPath}
        agySettingsPath={agySettingsPath}
        callbacks={callbacks.info ?? NOOP_INFO_CALLBACKS}
      />
    );
  } else if (state.helpOpen) {
    layerChildren.push(
      <HelpOverlayView
        locale={state.locale}
        commands={commands}
        onClose={callbacks.picker.onCloseHelp}
      />
    );
  }

  // `/settings` `<prefs>`: direct child of `layer` root when `supportsAside === true`
  // (never wrapped in `<overlay>`), or modal `<overlay>` fallback when `supportsAside === false`.
  if (state.settings && (!hasBlockingModal || state.supportsAside)) {
    layerChildren.push(
      <SettingsView
        state={state}
        settings={state.settings}
        config={config ?? DEFAULT_CONFIG}
        configPath={configPath}
        agySettingsPath={agySettingsPath}
        callbacks={callbacks.settings ?? NOOP_SETTINGS_CALLBACKS}
      />
    );
  }

  // Completion popup coexists with aside `/settings` when the composer holds focus
  const settingsBlocksCompletion = Boolean(state.settings && !state.supportsAside);
  if (!hasBlockingModal && !settingsBlocksCompletion && state.completion.open) {
    layerChildren.push(
      <PopupView
        locale={state.locale}
        completion={state.completion}
        callbacks={callbacks.popup}
      />
    );
  }

  if (state.activeToast) {
    layerChildren.push(
      <toast
        key={`toast-${state.activeToast.seq}`}
        text={state.activeToast.text}
        sub={state.activeToast.sub}
        tone={state.activeToast.tone}
        ttl={state.activeToast.ttl}
        action={state.activeToast.action}
        label={state.activeToast.label}
      />
    );
  }

  const useBlockingAskOverlay = Boolean(
    !hasBlockingModal &&
      state.activeQuestion &&
      (state.supportsPickerTap || state.terminalCols <= 64)
  );
  if (useBlockingAskOverlay && state.activeQuestion) {
    const q = state.activeQuestion;
    const isZh = state.locale === 'zh-CN';
    layerChildren.push(
      <overlay
        key="blocking-ask"
        role="omp.overlay.ask"
        anchor="bottom"
        size="md"
        modal
        lightDismiss={false}
        head={isZh ? '需要你的回答' : 'Question'}
        icon="question"
      >
        <col key="ask-body" role="omp.ask.card" gap="sm">
          {q.items.map(item => (
            <col key={item.id} gap="xs">
              <text key="q" role="omp.ask.question" text={item.prompt} wrap="word" />
              {item.choices && item.choices.length > 0 ? (
                <row key="pills" role="omp.ask.pills" gap="xs" wrap>
                  {item.choices.map(choice => {
                    const currentVal = q.answers[item.id];
                    const selected = Array.isArray(currentVal)
                      ? currentVal.includes(choice.value)
                      : currentVal === choice.value;
                    return (
                      <button
                        key={choice.value}
                        role="omp.ask.pill"
                        size="sm"
                        variant={selected ? 'primary' : 'default'}
                        on={selected}
                        text={choice.label}
                        onClick={() => callbacks.transcript.onQuestionChange(item.id, choice.value)}
                      />
                    );
                  })}
                </row>
              ) : null}
            </col>
          ))}
          <row key="actions" role="omp.actions" composerPart="actions" gap="sm" justify="end">
            <button
              key="cancel"
              role="omp.btn"
              size="sm"
              variant="quiet"
              text={isZh ? '取消' : 'Cancel'}
              onClick={() => callbacks.transcript.onQuestionCancel()}
            />
            <button
              key="submit"
              role="omp.btn"
              size="sm"
              variant="primary"
              text={isZh ? '提交' : 'Submit'}
              onClick={() => callbacks.transcript.onQuestionSubmit(q.answers)}
            />
          </row>
        </col>
      </overlay>
    );
  }

  const orphanedAskTool =
    !hasBlockingModal && !useBlockingAskOverlay && hasPendingApproval
      ? turns
          .flatMap(t => t.toolCalls)
          .find(tc => tc.status === 'ask' && !tc.awaitingPermission)
      : undefined;
  if (!hasBlockingModal && !useBlockingAskOverlay && (orphanedAskTool || (hasPendingApproval && turns.every(t => !t.toolCalls.some(tc => tc.status === 'ask'))))) {
    const isZh = state.locale === 'zh-CN';
    const targetToolId = orphanedAskTool?.toolCallId ?? '';
    layerChildren.push(
      <overlay
        key="blocking-permission"
        role="omp.overlay.permission"
        anchor="bottom"
        size="md"
        modal
        lightDismiss={false}
        head={isZh ? '权限审批' : 'Permission required'}
        icon="shield-alert"
      >
        <col key="perm-body" gap="sm">
          <text
            key="title"
            role="omp.approval.title"
            text={orphanedAskTool?.intent || orphanedAskTool?.title || (isZh ? '等待授权确认' : 'Waiting for approval')}
            wrap="word"
          />
          <row key="actions" role="omp.actions" composerPart="actions" gap="sm" justify="end">
            <button
              key="deny"
              role="omp.btn"
              size="sm"
              variant="danger"
              text={isZh ? '拒绝' : 'Deny'}
              onClick={() => callbacks.transcript.onApproveTool(targetToolId, 'deny')}
            />
            <button
              key="always"
              role="omp.btn"
              size="sm"
              text={isZh ? '始终允许' : 'Always'}
              onClick={() => callbacks.transcript.onApproveTool(targetToolId, 'always')}
            />
            <button
              key="allow"
              role="omp.btn"
              size="sm"
              variant="primary"
              text={isZh ? '允许' : 'Allow'}
              onClick={() => callbacks.transcript.onApproveTool(targetToolId, 'allow')}
            />
          </row>
        </col>
      </overlay>
    );
  }

  const layer: JSX.Element | undefined =
    layerChildren.length > 0 ? <col>{layerChildren}</col> : undefined;

  return {
    main,
    dock,
    ...(layer ? { layer } : {}),
  };
}
