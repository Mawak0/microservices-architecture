using Olympiad.Review.Domain;
namespace Olympiad.Review.Application;
public sealed class ReceiveReceipt(ITransactions transactions, IAcceptedReceipts receipts, ITaskAnswers tasks)
{
    public async Task<Outcome<CheckView>> Execute(CommandIdentity identity, string eventId, Receipt incoming,
        CancellationToken cancellationToken)
    {
        var replay = await transactions.Replay<CheckView>(identity, cancellationToken);
        if (replay is not null) return replay;
        var existing = (await transactions.Run<CheckSnapshot?>(null,
            s => new(s.Checks.FindByReceipt(incoming.Id)?.Snapshot()), cancellationToken)).Value;
        if (existing is not null)
        {
            // The original accepted receipt is immutable, even when a new photograph
            // has since replaced its working image. Older persisted snapshots may
            // need the original intake record once to verify a late duplicate.
            var accepted = existing.AcceptedReceipt ??
                await receipts.Get(incoming.Id, cancellationToken);
            if (accepted != incoming) throw new DomainFailure("RECEIPT_MISMATCH", FailureKind.Validation);
            return await transactions.Run(identity, s =>
            {
                var current = s.Checks.FindByReceipt(incoming.Id)!;
                if (!current.MatchesAcceptedReceipt(incoming))
                    throw new DomainFailure("RECEIPT_MISMATCH", FailureKind.Validation);
                var prior = s.Inbox.ReceiptForEvent(eventId);
                if (prior is not null && prior != incoming.Id) throw new DomainFailure("EVENT_ID_REUSED");
                s.Inbox.RememberReceipt(eventId, incoming.Id);
                return new Outcome<CheckView>(CheckView.From(current));
            }, cancellationToken);
        }
        var trusted = await receipts.Get(incoming.Id, cancellationToken);
        if (trusted != incoming) throw new DomainFailure("RECEIPT_MISMATCH", FailureKind.Validation);
        var reference = await tasks.Get(trusted.TaskId, cancellationToken);
        return await transactions.Run(identity, s =>
        {
            var priorId = s.Inbox.ReceiptForEvent(eventId);
            if (priorId is not null && priorId != incoming.Id)
                throw new DomainFailure("EVENT_ID_REUSED");
            var duplicate = s.Checks.FindByReceipt(incoming.Id);
            if (duplicate is not null)
            {
                if (!duplicate.MatchesAcceptedReceipt(incoming))
                    throw new DomainFailure("RECEIPT_MISMATCH", FailureKind.Validation);
                s.Inbox.RememberReceipt(eventId, incoming.Id);
                return new Outcome<CheckView>(CheckView.From(duplicate));
            }
            var check = AnswerCheck.Create(Guid.NewGuid().ToString(), trusted, reference);
            s.Checks.Save(check); s.Inbox.RememberReceipt(Required.Text(eventId), trusted.Id);
            var completion = s.Completions.Get(trusted.GameId);
            completion.Synchronize(trusted.AdmissionVersion);
            s.Completions.Save(completion);
            return new Outcome<CheckView>(CheckView.From(check), true);
        }, cancellationToken);
    }
}
