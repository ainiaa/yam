import {t} from "./i18n";
import {AttentionCard} from "./AttentionCard";
import type {InboxItem} from "./history";

type OpenNotice = (record: InboxItem["session"], receipt: InboxItem["receipt"], current: boolean) => void;
type Props = {
  items: readonly InboxItem[];
  titleFor: (summary: InboxItem["session"]["summary"]) => string;
  onOpen: OpenNotice;
  onMarkRead: OpenNotice;
  onReviewChanges?: OpenNotice;
};

export function SessionInbox({items, titleFor, onOpen, onMarkRead, onReviewChanges}: Props) {
  const pending = items.filter(({receipt, current}) => current && receipt.kind === "needs_permission");
  const notices = items.filter(({receipt, current}) => !(current && receipt.kind === "needs_permission"));
  const row = ({session, receipt, current}: InboxItem) => {
    const review = onReviewChanges && session.summary.cwd && ["response_finished", "needs_attention"].includes(receipt.kind)
      ? () => onReviewChanges(session, receipt, current) : undefined;
    return <AttentionCard
      key={JSON.stringify([session.summary.session_id, receipt.id])}
      session={session} receipt={receipt} title={titleFor(session.summary)}
      onOpen={() => onOpen(session, receipt, current)}
      onMarkRead={() => onMarkRead(session, receipt, current)} onReviewChanges={review}/>;
  };
  return <>
    {pending.length > 0 && <section className="inbox-group" aria-labelledby="inbox-approvals-title">
      <h2 id="inbox-approvals-title">{t("Pending approvals")}</h2>
      <ul>{pending.map(row)}</ul>
    </section>}
    {notices.length > 0 && <section className="inbox-group" aria-labelledby="inbox-notices-title">
      <h2 id="inbox-notices-title">{t("Notifications")}</h2>
      <ul>{notices.map(row)}</ul>
    </section>}
  </>;
}
