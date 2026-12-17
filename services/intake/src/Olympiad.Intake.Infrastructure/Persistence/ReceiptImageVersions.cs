using Olympiad.Intake.Application;
using Olympiad.Intake.Domain;
using Olympiad.Storage.S3;
using Npgsql;

namespace Olympiad.Intake.Infrastructure.Persistence;

internal sealed class ReceiptImageVersions(PostgresScope db) : IReceiptImageVersions
{
    public Task<bool> IsCancelledAsync(string retakeId, CancellationToken ct) =>
        db.ExistsAsync("SELECT 1 FROM retake_decisions WHERE request_id=@id AND cancelled", ct, ("@id", retakeId));

    // The unique decision is written in the same serializable transaction as the
    // replacement image. A cancellation and upload cannot both commit.
    public async Task<bool> DecideRetakeAsync(string retakeId, string receiptId, int baseVersion, bool cancel, CancellationToken ct)
    {
        var args = new (string, object?)[] { ("@id",retakeId), ("@receipt",receiptId), ("@version",baseVersion), ("@cancel",cancel) };
        await db.ExecuteAsync("""
            INSERT INTO retake_decisions(request_id,receipt_id,base_version,cancelled)
            SELECT @id,@receipt,@version,@cancel
            WHERE (SELECT max(version) FROM receipt_images WHERE receipt_id=@receipt)=@version
            ON CONFLICT(request_id) DO NOTHING
            """, ct, args);
        await using var command = db.Command("SELECT receipt_id,base_version,cancelled FROM retake_decisions WHERE request_id=@id", ("@id",retakeId));
        await using var reader = await command.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct) || reader.GetString(0) != receiptId || reader.GetInt32(1) != baseVersion)
            throw new IntakeException(IntakeError.RetakeConflict, "Retake version or identity has changed.");
        return reader.GetBoolean(2) == cancel;
    }

    public async Task<int> LatestAsync(string receiptId, CancellationToken ct)
    {
        await using var c = db.Command("SELECT coalesce(max(version),0) FROM receipt_images WHERE receipt_id=@id", ("@id", receiptId));
        return (int)(await c.ExecuteScalarAsync(ct))!;
    }

    public async Task<ImageReference?> FindAsync(string receiptId, int version, CancellationToken ct)
    {
        await using var c = db.Command("""
            SELECT object_key,media_type,image_size,image_sha256,download_ref FROM receipt_images
            WHERE receipt_id=@id AND version=@version
            """, ("@id", receiptId), ("@version", version));
        await using var r = await c.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? new(r.GetString(0),r.GetString(1),r.GetInt64(2),r.GetString(3),r.GetString(4)) : null;
    }

    public async Task AddAsync(StoredRetake retake, string actor, DateTimeOffset uploadedAt, ReadOnlyMemory<byte> image,
        string mediaType, CancellationToken ct)
    {
        var digest = S3Objects.Digest(image.Span);
        try
        {
            await db.ExecuteAsync("""
            INSERT INTO receipt_images(receipt_id,version,request_id,uploaded_by,uploaded_at,object_key,media_type,image_size,image_sha256,download_ref)
            VALUES(@id,@version,@request,@actor,@at,@key,@media,@size,@digest,@ref)
            """, ct, ("@id", retake.ReceiptId),("@version", retake.ImageVersion),("@request",retake.Id),
            ("@actor",actor),("@at",uploadedAt.UtcDateTime),("@key",S3Objects.Key(retake.ReceiptId,digest)),
            ("@media",mediaType),("@size",image.Length),("@digest",digest),("@ref",retake.ImageRef));
        }
        catch (PostgresException failure) when (failure.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            // A simultaneous claimant may have inserted this version/request after our
            // version check. Treat a losing claim as a business conflict, not a storage outage.
            throw new IntakeException(IntakeError.RetakeConflict, "This retake has already received a replacement.");
        }
    }
}
