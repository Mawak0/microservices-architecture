using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Application;

public sealed class GetImage(IIntakeUnitOfWork store, IImageReader images)
{
    // Leave database connections for writes and workers during bursts of photo views.
    private readonly SemaphoreSlim metadataSlots = new(12);

    public async Task<(byte[] Bytes, string ContentType)> ExecuteAsync(string receiptId, CancellationToken ct)
    {
        ImageReference metadata;
        await metadataSlots.WaitAsync(ct);
        try
        {
            metadata = await store.ExecuteAsync((tx, token) => tx.Receipts.ImageAsync(receiptId, token), ct)
                ?? throw new IntakeException(IntakeError.NotFound, "Accepted image not found.");
        }
        finally { metadataSlots.Release(); }
        return (await images.ReadAsync(metadata, ct), metadata.ContentType);
    }
}
