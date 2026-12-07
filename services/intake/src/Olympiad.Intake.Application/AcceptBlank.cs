using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Application;

public sealed record SubmitBlank(string QrToken, ReadOnlyMemory<byte> Image, string ImageMediaType, bool LegibilityConfirmed)
{
    public void Validate(ImageLimits limits)
    {
        if (!LegibilityConfirmed)
            throw new IntakeException(IntakeError.LegibilityNotConfirmed, "The observer must confirm image legibility.");
        if (string.IsNullOrWhiteSpace(QrToken) || ImageMediaType is not ("image/png" or "image/jpeg"))
            throw new IntakeException(IntakeError.ValidationError, "A QR token and supported image media type are required.");
        if (Image.Length == 0 || Image.Length > limits.MaximumBytes)
            throw new IntakeException(IntakeError.InvalidImage, "Image exceeds the configured byte limit or is empty.");
    }
}
public sealed record AcceptedBlank(Receipt Receipt, bool Replayed);
public sealed record ImageLimits(int MaximumBytes = 15 * 1024 * 1024);

public sealed class AcceptBlank(IIntakeUnitOfWork store, IBlankRegistry registry,
    IAdmissionGateway games, ITeamAdmissionGateway teams, IImageQrDecoder decoder,
    SubmissionFinalizer finalizer, IClock clock, ImageLimits limits)
{

    public async Task<AcceptedBlank> ExecuteAsync(SubmitBlank command, OperationIdentity operation, CancellationToken ct, string? queuedReceiptId = null)
    {
        var replay = await ReplayAsync(operation, ct);
        if (replay is not null) return new(replay, true);
        command.Validate(limits);
        if (queuedReceiptId is not null && await store.ExecuteAsync(
            (tx, token) => tx.Submissions.FindForOperationAsync(operation, token), ct) is not null)
            throw new IntakeException(IntakeError.IntakeBusy, "The verified upload will be resumed by its recovery worker.");
        var image = command.Image;
        var scanned = decoder.Decode(image, command.ImageMediaType);
        if (!string.Equals(scanned, command.QrToken, StringComparison.Ordinal))
            throw new IntakeException(IntakeError.QrMismatch, "The image QR does not match the submitted token.");
        var blank = await registry.VerifyAsync(scanned, ct); blank.RequireValid();
        var admission = await games.GetAsync(blank.GameId, ct);
        (await teams.GetAsync(blank.TeamId, ct)).RequireEligible(blank);
        var now = await clock.NowAsync(ct);
        admission.RequireOpen(now);
        var pending = new PendingSubmission(queuedReceiptId ?? Guid.NewGuid().ToString(), blank, image, command.ImageMediaType,
            operation, Guid.NewGuid().ToString(), now.AddSeconds(30));
        for (var attempt = 0; ; attempt++)
        {
            var result = await store.ExecuteAsync(async (tx, token) =>
            {
                var prior = await tx.Operations.FindAsync(operation, token);
                if (prior is not null)
                    return new ReservationResult(await tx.Receipts.FindAsync(prior.Match(operation).ReceiptId!, token), false);
                var priorPending = await tx.Submissions.FindForOperationAsync(operation, token);
                if (priorPending is not null)
                {
                    if (priorPending.Operation.Fingerprint != operation.Fingerprint)
                        throw new IntakeException(IntakeError.IdempotencyKeyReused, "The key belongs to a different pending request.");
                    return new ReservationResult(null, true);
                }
                var session = await tx.Sessions.FindAsync(blank.GameId, token)
                    ?? throw new IntakeException(IntakeError.IntakeClosed, "Intake has not been opened.");
                session.RequireAccepting(admission, now);
                if (await tx.Receipts.ExistsForBlankAsync(blank.BlankId, token) || await tx.Submissions.ExistsForBlankAsync(blank.BlankId, token))
                    throw new IntakeException(IntakeError.BlankAlreadyAccepted, "The blank is already accepted or reserved by an upload.");
                await tx.Submissions.AddAsync(pending, token);
                return new ReservationResult(null, false);
            }, ct);
            if (result.Receipt is not null) return new(result.Receipt, true);
            if (result.WaitForOwner)
            {
                if (queuedReceiptId is not null || attempt >= 400) throw new IntakeException(IntakeError.IntakeBusy, "The original upload is still pending; retry with the same key.");
                await Task.Delay(50, ct); continue;
            }
            break;
        }
        try { return new(await finalizer.ExecuteAsync(pending, ct), false); }
        catch (IntakeException exception) when (SubmissionFinalizer.IsDefinitive(exception.Error) ||
            (queuedReceiptId is null && exception.Error == IntakeError.StorageUnavailable))
        {
            if (!await finalizer.AbandonAsync(pending, exception, CancellationToken.None))
                throw new IntakeException(IntakeError.IntakeBusy, "Upload reservation ownership changed.");
            throw;
        }
    }

    private Task<Receipt?> ReplayAsync(OperationIdentity operation, CancellationToken ct) => store.ExecuteAsync(async (tx, token) =>
    {
        var prior = await tx.Operations.FindAsync(operation, token);
        return prior is null ? null : await tx.Receipts.FindAsync(prior.Match(operation).ReceiptId!, token);
    }, ct);
    private sealed record ReservationResult(Receipt? Receipt, bool WaitForOwner);
}
