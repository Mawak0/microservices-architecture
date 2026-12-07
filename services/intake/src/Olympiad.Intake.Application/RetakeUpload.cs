using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Application;

public sealed record RetakeAuthorization(string Id, string CheckId, string ReceiptId, string BlankId, string GameId,
    int ImageVersion, bool RequiresApproval, bool Approved);
public interface IRetakeAuthorization
{
    Task<RetakeAuthorization> GetAsync(string checkId, string requestId, CancellationToken ct);
}
public sealed record StoredRetake(string Id, string ReceiptId, int ImageVersion, string ImageRef, DateTimeOffset AcceptedAt);
public sealed record UploadRetake(string CheckId, string RetakeId, string QrToken, ReadOnlyMemory<byte> Image,
    string MediaType, bool Confirmed);

public interface IReceiptImageVersions
{
    Task<bool> DecideRetakeAsync(string retakeId, string receiptId, int baseVersion, bool cancel, CancellationToken ct);
    Task<bool> IsCancelledAsync(string retakeId, CancellationToken ct);
    Task<int> LatestAsync(string receiptId, CancellationToken ct);
    Task<ImageReference?> FindAsync(string receiptId, int version, CancellationToken ct);
    Task AddAsync(StoredRetake retake, string actor, DateTimeOffset uploadedAt, ReadOnlyMemory<byte> image,
        string mediaType, CancellationToken ct);
}

public sealed class RetakeUpload(IIntakeUnitOfWork store, RetakeAdmission admission,
    IImageQrDecoder decoder, IImageStorage images, ImageLimits limits)
{
    public async Task<StoredRetake> ExecuteAsync(string receiptId, UploadRetake command, string actorId,
        OperationIdentity operation, CancellationToken ct)
    {
        var (receipt, prior) = await store.ExecuteAsync(async (s, token) =>
        {
            var result = (await s.Operations.FindAsync(operation, token))?.Match(operation);
            return (await s.Receipts.FindAsync(receiptId, token), result);
        }, ct);
        if (receipt is null) throw new IntakeException(IntakeError.NotFound, "Accepted answer not found.");
        if (prior?.ImageVersion is { } previous) return Reply(receipt, command.RetakeId, previous);

        try
        {
            return await ApplyAsync(receipt, command, actorId, operation, ct);
        }
        catch (IntakeException failure) when (failure.Error is IntakeError.RetakeConflict or IntakeError.NotFound or
            IntakeError.RetakeApprovalRequired or IntakeError.DependencyUnavailable or IntakeError.StorageUnavailable)
        {
            // A matching command may have been committed by another worker since our initial
            // lookup, closing its ticket before either authorization. Only the same fingerprint
            // can replay that accepted result; competitors still receive the stale-ticket error.
            var replay = await store.ExecuteAsync(async (s, token) =>
                (await s.Operations.FindAsync(operation, token))?.Match(operation), ct);
            if (replay?.ImageVersion is { } completed) return Reply(receipt, command.RetakeId, completed);
            throw;
        }
    }

    private async Task<StoredRetake> ApplyAsync(Receipt receipt, UploadRetake command, string actorId,
        OperationIdentity operation, CancellationToken ct)
    {
        if (!command.Confirmed) throw new IntakeException(IntakeError.LegibilityNotConfirmed, "Confirm the new image.");
        if (command.MediaType is not ("image/png" or "image/jpeg") || command.Image.Length == 0 ||
            command.Image.Length > limits.MaximumBytes)
            throw new IntakeException(IntakeError.InvalidImage, "Invalid image type or size.");
        var tokenFromImage = decoder.Decode(command.Image, command.MediaType);
        if (tokenFromImage != command.QrToken) throw new IntakeException(IntakeError.QrMismatch, "QR differs from the image.");
        await admission.VerifyBlankAsync(receipt, tokenFromImage, ct);
        var selection = new RetakeSelection(receipt.Id, command.CheckId, command.RetakeId);
        var original = await admission.AuthorizeAsync(receipt, selection, ct);
        await admission.RequireCurrentVersionAsync(receipt.Id, original.Ticket.ImageVersion, ct);
        await images.SaveAsync(receipt.Id, receipt.Blank.BlankId, command.Image, command.MediaType, ct);

        // The request can change while the image is being persisted. Never commit a replacement
        // based on an earlier authorization or on a newer version of the same request.
        var current = await admission.AuthorizeAsync(receipt, selection, ct);
        RetakeAdmission.RequireVersion(original.Ticket.ImageVersion, current.Ticket.ImageVersion);
        var ticket = current.Ticket;

        return await store.ExecuteAsync(async (s, token) =>
        {
            var saved = (await s.Operations.FindAsync(operation, token))?.Match(operation);
            if (saved?.ImageVersion is { } replay) return Reply(receipt, command.RetakeId, replay);
            RetakeAdmission.RequireVersion(ticket.ImageVersion, await s.Images.LatestAsync(receipt.Id, token));
            if (!await s.Images.DecideRetakeAsync(ticket.Id, receipt.Id, ticket.ImageVersion, false, token))
                throw new IntakeException(IntakeError.RetakeConflict, "This retake was cancelled.");
            // Re-evaluate time after the decision is locked. Throwing here rolls back
            // that decision, so a later approved upload can still succeed.
            var now = await admission.RequireCurrentWindowAsync(current, token);
            var result = Reply(receipt, command.RetakeId, ticket.ImageVersion + 1);
            await s.Images.AddAsync(result, actorId, now, command.Image, command.MediaType, token);
            await s.Operations.SaveAsync(operation, new(receipt.Id, ImageVersion: result.ImageVersion), token);
            await s.Outbox.AddAsync(new RetakeImageStored(Guid.NewGuid().ToString(), now, receipt.Id,
                new(ticket.Id, ticket.CheckId, receipt.Id, ticket.BlankId, ticket.GameId, result.ImageVersion, receipt.AdmissionVersion))
            {
                OperationId = operation.WorkflowId,
                ProcessVersion = operation.WorkflowVersion
            }, token);
            return result;
        }, ct);
    }

    private static StoredRetake Reply(Receipt receipt, string id, int version) =>
        new(id, receipt.Id, version, $"/receipts/{receipt.Id}/image/versions/{version}", receipt.AcceptedAt);
}
