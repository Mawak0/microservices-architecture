using Microsoft.Data.Sqlite;
using Olympiad.Intake.Application;
using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Infrastructure.Persistence;

internal sealed class ReceiptUploadRepository(SqliteScope db) : IReceiptUploadRepository
{
    private const string Columns = "id,received_at,scope,fingerprint,error_code,error_message";

    public Task<UploadReceipt?> FindAsync(string id, CancellationToken ct) => Find("id=$id", ct, ("$id", id));

    public Task<UploadReceipt?> FindForOperationAsync(OperationIdentity operation, CancellationToken ct) =>
        Find("scope=$scope AND operation_key=$key", ct, ("$scope", operation.Scope), ("$key", operation.Key));

    private async Task<UploadReceipt?> Find(string predicate, CancellationToken ct, params (string, object?)[] parameters)
    {
        await using var command = db.Command($"SELECT {Columns} FROM receipt_uploads WHERE {predicate}", parameters);
        await using var reader = await command.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? Read(reader) : null;
    }

    public Task AddAsync(UploadReceipt upload, OperationIdentity operation, SubmitBlank command, CancellationToken ct) =>
        db.ExecuteAsync("""
            INSERT INTO receipt_uploads(id,received_at,scope,operation_key,fingerprint,qr_token,image,media_type)
            VALUES($id,$at,$scope,$key,$fingerprint,$qr,$image,$media)
            """, ct, ("$id", upload.Id), ("$at", SqliteScope.Timestamp(upload.ReceivedAt)), ("$scope", operation.Scope),
            ("$key", operation.Key), ("$fingerprint", operation.Fingerprint), ("$qr", command.QrToken),
            ("$image", command.Image.ToArray()), ("$media", command.ImageMediaType));

    public async Task<UploadWork?> ClaimAsync(string workerToken, DateTimeOffset now, DateTimeOffset leaseUntil, CancellationToken ct)
    {
        await using var command = db.Command($"""
            UPDATE receipt_uploads SET worker_token=$worker,lease_until=$lease WHERE id=(
                SELECT id FROM receipt_uploads WHERE image IS NOT NULL AND (lease_until IS NULL OR lease_until<=$now)
                ORDER BY received_at,id LIMIT 1)
            RETURNING {Columns},operation_key,qr_token,image,media_type
            """, ("$worker", workerToken), ("$lease", SqliteScope.Timestamp(leaseUntil)), ("$now", SqliteScope.Timestamp(now)));
        await using var reader = await command.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct)) return null;
        var upload = Read(reader);
        return new(upload, new(upload.Scope, reader.GetString(6), upload.Fingerprint),
            new(reader.GetString(7), reader.GetFieldValue<byte[]>(8), reader.GetString(9), true), workerToken);
    }

    public Task FinishAsync(UploadWork work, SubmissionRejection? rejection, CancellationToken ct) => db.ExecuteAsync("""
        UPDATE receipt_uploads SET qr_token=NULL,image=NULL,media_type=NULL,worker_token=NULL,lease_until=NULL,
            error_code=$code,error_message=$message WHERE id=$id AND worker_token=$worker
        """, ct, ("$code", rejection?.Error.ToString()), ("$message", rejection?.Message), ("$id", work.Upload.Id), ("$worker", work.WorkerToken));

    public Task RetryAsync(UploadWork work, DateTimeOffset retryAt, CancellationToken ct) => db.ExecuteAsync("""
        UPDATE receipt_uploads SET worker_token=NULL,lease_until=$retry WHERE id=$id AND worker_token=$worker
        """, ct, ("$retry", SqliteScope.Timestamp(retryAt)), ("$id", work.Upload.Id), ("$worker", work.WorkerToken));

    private static UploadReceipt Read(SqliteDataReader reader) => new(reader.GetString(0), DateTimeOffset.Parse(reader.GetString(1)),
        reader.GetString(2), reader.GetString(3), reader.IsDBNull(4) ? null : new(Enum.Parse<IntakeError>(reader.GetString(4)), reader.GetString(5)));
}
