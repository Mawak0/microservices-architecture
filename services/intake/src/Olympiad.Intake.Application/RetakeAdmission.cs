using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Application;

public sealed record RetakeSelection(string ReceiptId, string CheckId, string RetakeId);
public sealed record AuthorizedRetake(RetakeAuthorization Ticket, DateTimeOffset CheckedAt, DateTimeOffset SubmissionDeadline);

/// <summary>Revalidates the same original blank and the currently open request for both preview and upload.</summary>
public sealed class RetakeAdmission(IIntakeUnitOfWork store, IBlankRegistry registry,
    IRetakeAuthorization authorization, IAdmissionGateway games, IClock clock)
{
    public async Task<BlankBinding> PreviewAsync(string gameId, string qrToken, RetakeSelection selection, CancellationToken ct)
    {
        var receipt = await store.ExecuteAsync((s, token) => s.Receipts.FindAsync(selection.ReceiptId, token), ct)
            ?? throw new IntakeException(IntakeError.NotFound, "Accepted answer not found.");
        PreviewBlank.RequireSameGame(gameId, receipt.Blank);
        var blank = await VerifyBlankAsync(receipt, qrToken, ct);
        var current = await AuthorizeAsync(receipt, selection, ct);
        await RequireCurrentVersionAsync(receipt.Id, current.Ticket.ImageVersion, ct);
        if (await store.ExecuteAsync((s, token) => s.Images.IsCancelledAsync(selection.RetakeId, token), ct))
            throw new IntakeException(IntakeError.RetakeConflict, "This retake was cancelled.");
        return blank;
    }

    internal async Task<BlankBinding> VerifyBlankAsync(Receipt receipt, string qrToken, CancellationToken ct)
    {
        var actual = await registry.VerifyAsync(qrToken, ct);
        actual.RequireValid();
        var original = receipt.Blank;
        // The registry's immutable blank identifier also identifies its modifier. Older receipt rows
        // do not duplicate that metadata, so do not compare a missing historical modifier.
        if (actual.BlankId != original.BlankId || actual.TeamId != original.TeamId ||
            actual.GameId != original.GameId || actual.TaskId != original.TaskId ||
            actual.TaskNumber != original.TaskNumber || original.Modifier is not null && original.Modifier != actual.Modifier)
            throw new IntakeException(IntakeError.QrMismatch, "Retake must show the accepted blank.");
        return actual;
    }

    internal async Task<AuthorizedRetake> AuthorizeAsync(Receipt receipt, RetakeSelection selection, CancellationToken ct)
    {
        var ticket = await authorization.GetAsync(selection.CheckId, selection.RetakeId, ct);
        if (ticket.Id != selection.RetakeId || ticket.CheckId != selection.CheckId || ticket.ReceiptId != receipt.Id ||
            ticket.GameId != receipt.Blank.GameId || ticket.BlankId != receipt.Blank.BlankId || ticket.ImageVersion < 1)
            throw new IntakeException(IntakeError.RetakeConflict, "Retake is not valid for this receipt.");
        var game = await games.GetAsync(ticket.GameId, ct);
        var now = await clock.NowAsync(ct);
        if (game.GameId != ticket.GameId || game.Status is "completed" or "published" or "finished")
            throw new IntakeException(IntakeError.RetakeConflict, "Review is finalized or the game changed.");
        if (!ticket.Approved && (ticket.RequiresApproval || now >= game.SubmissionDeadline))
            throw new IntakeException(IntakeError.RetakeApprovalRequired, "An administrator must approve this retake.");
        return new(ticket, now, game.SubmissionDeadline);
    }

    internal async Task<DateTimeOffset> RequireCurrentWindowAsync(AuthorizedRetake authorized, CancellationToken ct)
    {
        var now = await clock.NowAsync(ct);
        if (!authorized.Ticket.Approved && (authorized.Ticket.RequiresApproval || now >= authorized.SubmissionDeadline))
            throw new IntakeException(IntakeError.RetakeApprovalRequired, "An administrator must approve this retake.");
        return now;
    }

    internal async Task RequireCurrentVersionAsync(string receiptId, int expected, CancellationToken ct)
    {
        var current = await store.ExecuteAsync((s, token) => s.Images.LatestAsync(receiptId, token), ct);
        RequireVersion(expected, current);
    }

    internal static void RequireVersion(int expected, int current)
    {
        if (current != expected)
            throw new IntakeException(IntakeError.RetakeConflict, "This retake has already received a replacement.");
    }
}
