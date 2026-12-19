import { useEffect, useMemo, useState } from "react";
import type {
  MinutesHistoryEntry,
  MinutesVersion,
  SummaryItem,
  TranscriptSegment,
} from "../shared/contracts";
import {
  MINUTES_EDIT_LIMIT,
  MINUTES_HISTORY_LIMIT,
  VERSION_KIND_LABELS,
  diffMinutes,
} from "../shared/minutes-history";
import { Icon } from "./icons";
import { NoteCard, kindOrder, kinds } from "./NoteCard";
import "./minutes-history.css";

function dateTimeLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ko-KR", {
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}
const kindColors = {
  live: "muted",
  final: "blue",
  approved: "green",
  manual: "amber",
} as const;

function countSummary(entry: MinutesHistoryEntry): string {
  const parts = kindOrder
    .filter((kind) => entry.counts[kind])
    .map((kind) => `${kinds[kind].label} ${entry.counts[kind]}`);
  return parts.length
    ? `${parts.join(" · ")} · 전체 ${entry.item_count}`
    : "항목 없음";
}

function EntryHeading({ entry }: { entry: MinutesHistoryEntry }) {
  return (
    <div className="history-entry-heading">
      <span className={`badge ${kindColors[entry.kind]} small-badge`}>
        {VERSION_KIND_LABELS[entry.kind]}
      </span>
      <strong>버전 {entry.revision}</strong>
      {entry.current && <span className="history-current">현재</span>}
      <span className="history-time">{dateTimeLabel(entry.created_at)}</span>
    </div>
  );
}

/**
 * Read-only change history of the minutes. Lists stored versions and shows a
 * chosen one in the normal card layout, optionally diffed against the current items.
 */
export function MinutesHistoryPanel({
  meetingId,
  revisionKey,
  currentItems,
  segments,
  onClose,
  onEvidence,
  onError,
}: {
  meetingId: string;
  /** Changes whenever the history may have grown (revision/approval). */
  revisionKey: string;
  currentItems: SummaryItem[];
  segments: TranscriptSegment[];
  onClose: () => void;
  onEvidence: (segmentId: string) => void;
  onError: (error: unknown) => void;
}) {
  const [entries, setEntries] = useState<MinutesHistoryEntry[] | null>(null);
  const [selected, setSelected] = useState<MinutesVersion | null>(null);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [compare, setCompare] = useState(false);

  useEffect(() => {
    let cancelled = false;
    window.meetive
      .getMinutesHistory(meetingId)
      .then((list) => {
        if (!cancelled) setEntries(list);
      })
      .catch((error) => {
        if (!cancelled) {
          setEntries([]);
          onError(error);
        }
      });
    return () => {
      cancelled = true;
    };
    // onError is a stable notifier; reload only when the history can change.
  }, [meetingId, revisionKey]);

  const open = (entry: MinutesHistoryEntry) => {
    setLoadingId(entry.id);
    window.meetive
      .getMinutesVersion(meetingId, entry.id)
      .then((version) => {
        setSelected(version);
        setCompare(false);
      })
      .catch(onError)
      .finally(() => setLoadingId(null));
  };

  const diff = useMemo(
    () => (selected ? diffMinutes(selected.items, currentItems) : null),
    [selected, currentItems],
  );

  if (selected && diff) {
    const visible = selected.items.filter((item) => !item.invalidated);
    return (
      <>
        <div className="history-toolbar">
          <button
            className="button subtle small"
            onClick={() => setSelected(null)}
          >
            <Icon name="back" size={14} />
            목록
          </button>
          <div className="summary-tabs history-mode" role="tablist">
            <button
              role="tab"
              aria-selected={!compare}
              className={!compare ? "selected" : ""}
              onClick={() => setCompare(false)}
            >
              이 버전 보기
            </button>
            <button
              role="tab"
              aria-selected={compare}
              className={compare ? "selected" : ""}
              onClick={() => setCompare(true)}
            >
              현재 버전과 비교
            </button>
          </div>
        </div>
        <div className="summary-scroll history-scroll">
          <div className="history-version-info">
            <EntryHeading entry={selected.entry} />
            <p>
              읽기 전용 화면입니다.
              {selected.entry.approved_at &&
                ` ${dateTimeLabel(selected.entry.approved_at)}에 검토 완료로 표시되었습니다.`}
              {selected.entry.partial &&
                " 누락 구간이 있는 상태에서 정리된 버전입니다."}
            </p>
          </div>
          {!compare ? (
            !visible.length ? (
              <p className="history-empty">
                이 버전에는 회의록 항목이 없습니다.
              </p>
            ) : (
              kindOrder.map((kind) => {
                const items = visible.filter((item) => item.kind === kind);
                if (!items.length) return null;
                return (
                  <div className={`note-group kind-${kind}`} key={kind}>
                    <h3>
                      <Icon name={kinds[kind].icon} size={16} />
                      {kinds[kind].label}
                      <span>{items.length}</span>
                    </h3>
                    {items.map((item) => (
                      <NoteCard
                        key={item.id}
                        item={item}
                        segments={segments}
                        onEvidence={onEvidence}
                      />
                    ))}
                  </div>
                );
              })
            )
          ) : (
            <>
              <div className="history-diff-summary">
                <span className="diff-added">추가 {diff.added.length}</span>
                <span className="diff-removed">삭제 {diff.removed.length}</span>
                <span className="diff-changed">변경 {diff.changed.length}</span>
                <span>동일 {diff.unchanged.length}</span>
                <small>선택한 버전 → 현재 회의록</small>
              </div>
              {!diff.added.length &&
                !diff.removed.length &&
                !diff.changed.length && (
                  <p className="history-empty">
                    현재 회의록과 내용이 같습니다.
                  </p>
                )}
              {diff.changed.length > 0 && (
                <div className="note-group">
                  <h3>
                    <Icon name="edit" size={16} />
                    변경된 항목<span>{diff.changed.length}</span>
                  </h3>
                  {diff.changed.map((change) => (
                    <NoteCard
                      key={change.after.id}
                      item={change.after}
                      segments={segments}
                      onEvidence={onEvidence}
                      diff={{
                        status: "changed",
                        before: change.before,
                        fields: change.fields,
                      }}
                    />
                  ))}
                </div>
              )}
              {diff.added.length > 0 && (
                <div className="note-group">
                  <h3>
                    <Icon name="plus" size={16} />
                    추가된 항목<span>{diff.added.length}</span>
                  </h3>
                  {diff.added.map((item) => (
                    <NoteCard
                      key={item.id}
                      item={item}
                      segments={segments}
                      onEvidence={onEvidence}
                      diff={{ status: "added" }}
                    />
                  ))}
                </div>
              )}
              {diff.removed.length > 0 && (
                <div className="note-group">
                  <h3>
                    <Icon name="trash" size={16} />
                    삭제된 항목<span>{diff.removed.length}</span>
                  </h3>
                  {diff.removed.map((item) => (
                    <NoteCard
                      key={item.id}
                      item={item}
                      segments={segments}
                      onEvidence={onEvidence}
                      diff={{ status: "removed" }}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </>
    );
  }

  return (
    <>
      <div className="history-toolbar">
        <button className="button subtle small" onClick={onClose}>
          <Icon name="back" size={14} />
          현재 회의록
        </button>
        <span className="history-title">
          <Icon name="history" size={14} />
          변경 이력
        </span>
      </div>
      <div className="summary-scroll history-scroll">
        {entries === null ? (
          <div className="loading-block">
            <span className="spinner" />
            이력을 불러오는 중
          </div>
        ) : !entries.length ? (
          <p className="history-empty">
            아직 저장된 회의록 버전이 없습니다. 회의 내용이 정리되면 버전이
            기록됩니다.
          </p>
        ) : (
          <ul className="history-list">
            {entries.map((entry) => (
              <li key={entry.id}>
                <button
                  className="history-entry"
                  disabled={loadingId !== null}
                  onClick={() => open(entry)}
                >
                  <EntryHeading entry={entry} />
                  <span className="history-counts">
                    {countSummary(entry)}
                    {entry.partial && " · 누락 구간 포함"}
                  </span>
                  {entry.approved_at && (
                    <span className="history-approved">
                      <Icon name="check" size={11} />
                      {dateTimeLabel(entry.approved_at)}에 검토 완료
                    </span>
                  )}
                  {loadingId === entry.id && <span className="spinner" />}
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="history-note">
          자동 정리·최종 버전은 최근 {MINUTES_HISTORY_LIMIT}개(검토 완료본은
          모두), 직접 수정 버전은 최근 {MINUTES_EDIT_LIMIT}개까지 보관합니다.
          직접 수정 버전은 이 기능이 추가된 이후의 수정부터 기록됩니다.
        </p>
      </div>
    </>
  );
}
