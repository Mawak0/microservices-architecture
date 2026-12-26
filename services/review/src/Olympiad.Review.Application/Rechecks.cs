using Olympiad.Review.Domain;

namespace Olympiad.Review.Application;

public sealed record RecheckPreview(int Count, int Blocked, int InProgress, string Selection);
public sealed record RecheckRequest(string GameId, string TaskId, string Reason, string Selection);
public sealed record RecheckResult(string GameId, string TaskId, int Reopened);

public sealed class Rechecks(ITransactions transactions)
{
    private static (AnswerCheck[] Candidates, RecheckPreview Preview) Select(IReviewSession s, string game, string task)
    {
        Required.Text(game);
        Required.Text(task);
        if (s.Completions.Get(game).Snapshot().Published) throw new DomainFailure("RESULTS_PUBLISHED");
        var rows = s.Checks.ForGame(game).Where(c => c.Receipt.TaskId == task && c.Revision > 0)
            .OrderBy(c => c.Id, StringComparer.Ordinal).ToArray();
        var candidates = rows.Where(c => c.Stage == CheckStage.Checked && c.Verdict != null && c.Retake is null).ToArray();
        var inProgress = rows.Count(c => c.RecheckReason != null);
        using var buffer = new MemoryStream();
        using (var fields = new BinaryWriter(buffer, System.Text.Encoding.UTF8, leaveOpen: true))
        {
            fields.Write(game);
            fields.Write(task);
            foreach (var check in rows)
            {
                fields.Write(check.Id);
                fields.Write(check.Revision);
                fields.Write((int)check.Stage);
                fields.Write(check.Receipt.ImageRef);
                fields.Write(check.Receipt.ImageVersion);
            }
        }
        var selection = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(buffer.ToArray()));
        return (candidates, new(candidates.Length, rows.Length - candidates.Length - inProgress, inProgress, selection));
    }

    public async Task<RecheckPreview> Preview(string game, string task, CancellationToken ct) =>
        (await transactions.Run<RecheckPreview>(null, s => new(Select(s, game, task).Preview), ct)).Value;

    public Task<Outcome<RecheckResult>> Execute(CommandIdentity identity, RecheckRequest request, CancellationToken ct) =>
        transactions.Run<RecheckResult>(identity, s =>
        {
            var reason = Required.Text(request.Reason).Trim();
            if (reason.Length > 500) throw new DomainFailure("VALIDATION_ERROR", FailureKind.Validation);
            var (rows, preview) = Select(s, request.GameId, request.TaskId);
            if (preview.Selection != request.Selection || preview.Blocked + preview.InProgress > 0 || rows.Length == 0)
                throw new DomainFailure("RECHECK_CONFLICT");
            foreach (var check in rows)
            {
                check.Reopen(reason);
                s.Checks.Save(check);
            }
            return new(new(request.GameId, request.TaskId, rows.Length));
        }, ct);
}
