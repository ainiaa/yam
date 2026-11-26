import {Check, ChevronRight} from "lucide-react";
import {t} from "./i18n";
import {captureAttention} from "./attention-actions";
import type {InboxItem} from "./history";

type Props = {
  session: InboxItem["session"];
  receipt: InboxItem["receipt"];
  title: string;
  onOpen: () => void;
  onMarkRead: () => void;
  onReviewChanges?: () => void;
};

export function AttentionCard({session, receipt, title, onOpen, onMarkRead, onReviewChanges}: Props) {
  const {label} = captureAttention(session, receipt);
  return <li className="inbox-notice" data-unread={!receipt.read}>
    <button type="button" className="inbox-notice-open" onClick={onOpen}>
      <span className="inbox-unread-dot" aria-hidden="true"/>
      <span className="inbox-notice-copy">
        <strong>{title}</strong>
        <span className="inbox-notice-summary">
          <span className="inbox-event-label">{t(label)}</span>
          {session.summary.cwd && <span className="inbox-notice-path" title={session.summary.cwd}>{session.summary.cwd}</span>}
        </span>
        {receipt.error && <span className="inbox-notice-error">{t(receipt.error)}</span>}
        {!receipt.read && <span className="sr-only">{t("Unread")}</span>}
      </span>
      <ChevronRight aria-hidden="true"/>
    </button>
    <div className="inbox-notice-actions">
      {onReviewChanges && <button type="button" className="secondary-button" onClick={onReviewChanges}>{t("Review task changes")}</button>}
      {!receipt.read && <button type="button" className="icon-button small"
        aria-label={t("Mark as read")} title={t("Mark as read")} onClick={onMarkRead}><Check aria-hidden="true"/></button>}
    </div>
  </li>;
}
