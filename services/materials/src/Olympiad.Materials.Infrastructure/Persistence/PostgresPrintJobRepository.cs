using Npgsql;
using Olympiad.Materials.Application;
using Olympiad.Materials.Domain;
using System.Globalization;

namespace Olympiad.Materials.Infrastructure.Persistence;

internal sealed class PostgresPrintJobRepository(NpgsqlConnection connection, NpgsqlTransaction transaction)
    : PostgresRepository(connection, transaction), IPrintJobRepository
{
    private static string CacheKey(string game, string? team, PrintSnapshot snapshot)
    {
        var bytes = System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(
            new { renderer = "pdf-v1", game, team, document = StoredSnapshot.Serialize(snapshot) });
        return Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes));
    }

    public Task<PrintJob?> FindReusableAsync(string game, string? team, PrintSnapshot snapshot, CancellationToken ct)
        => FindByAsync("""
            cache_key=@key AND (status IN ('Pending','Running') OR
                (status='Completed' AND cache_until > now() AND
                    EXISTS (SELECT 1 FROM pdf_artifacts a WHERE a.print_job_id=print_jobs.id)))
            ORDER BY created_order DESC LIMIT 1
            """, [("@key", CacheKey(game, team, snapshot))], ct);

    public async Task AddAsync(PrintJob job, CancellationToken cancellationToken)
    {
        await using var command = Command("""
            INSERT INTO print_jobs(cache_key,cache_until,id,game_id,team_id,snapshot_json,status,artifact_url,error_code,error_message,processing_token,processing_expires_at,next_attempt_at,storage_failures,created_order)
            VALUES(@cache,now()+interval '7 days',@id,@game,@team,@snapshot,@status,@artifact,@code,@message,@token,@expiry,@retry,@failures,(SELECT COALESCE(MAX(created_order),0)+1 FROM print_jobs))
            """, ("@cache", CacheKey(job.GameId, job.TeamId, job.Snapshot)), ("@id", job.Id), ("@game", job.GameId), ("@team", job.TeamId), ("@snapshot", StoredSnapshot.Serialize(job.Snapshot)), ("@status", job.Status.ToString()),
            ("@artifact",job.ArtifactUrl),("@code",job.Error?.Code),("@message",job.Error?.Message),("@token",job.ProcessingToken),("@expiry",job.ProcessingExpiresAt?.ToUniversalTime().ToString("O")),("@retry",job.NextAttemptAt?.ToUniversalTime().ToString("O")),("@failures",job.StorageFailures));
        await command.ExecuteNonQueryAsync(cancellationToken);
        // Evict only reusable links. Historical jobs, files and idempotent replays remain valid.
        await using var prune = Command("""
            UPDATE print_jobs SET cache_key=NULL, cache_until=NULL
            WHERE cache_key IS NOT NULL AND status IN ('Completed','Failed') AND
              (status='Failed' OR cache_until<=now() OR id IN (
                SELECT id FROM print_jobs WHERE status='Completed' AND cache_key IS NOT NULL
                ORDER BY created_order DESC OFFSET 999))
            """);
        await prune.ExecuteNonQueryAsync(cancellationToken);
    }
    public Task<PrintJob?> FindAsync(string id, CancellationToken cancellationToken) => FindByAsync("id=@id", [("@id", id)], cancellationToken);
    public Task<PrintJob?> FindNextPendingAsync(DateTimeOffset now, CancellationToken cancellationToken) =>
        FindByAsync("(status='Pending' AND (next_attempt_at IS NULL OR next_attempt_at<=@now)) OR (status='Running' AND processing_expires_at<=@now) ORDER BY created_order LIMIT 1", [("@now", now.ToUniversalTime().ToString("O"))], cancellationToken);
    private async Task<PrintJob?> FindByAsync(string where, (string, object?)[] parameters, CancellationToken cancellationToken)
    {
        await using var command = Command($"SELECT id,game_id,team_id,snapshot_json,status,artifact_url,error_code,error_message,processing_token,processing_expires_at,next_attempt_at,storage_failures FROM print_jobs WHERE {where}", parameters);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken)) return null;
        var failure = reader.IsDBNull(6) ? null : new PrintFailure(reader.GetString(6), reader.GetString(7));
        var expiry = reader.IsDBNull(9) ? (DateTimeOffset?)null : DateTimeOffset.Parse(reader.GetString(9), CultureInfo.InvariantCulture);
        return new(reader.GetString(0), reader.GetString(1), NullableText(reader, 2), StoredSnapshot.Deserialize(reader.GetString(3)),
            Enum.Parse<PrintStatus>(reader.GetString(4)), NullableText(reader, 5), failure, NullableText(reader, 8), expiry,
            reader.IsDBNull(10) ? null : DateTimeOffset.Parse(reader.GetString(10), CultureInfo.InvariantCulture), reader.GetInt32(11));
    }
    public async Task SaveAsync(PrintJob job, CancellationToken cancellationToken)
    {
        await using var command = Command("""
            UPDATE print_jobs SET status=@status,artifact_url=@artifact,error_code=@code,error_message=@message,
            processing_token=@token,processing_expires_at=@expiry,next_attempt_at=@retry,storage_failures=@failures WHERE id=@id
            """, ("@id", job.Id), ("@status", job.Status.ToString()), ("@artifact", job.ArtifactUrl), ("@code", job.Error?.Code),
            ("@message", job.Error?.Message), ("@token", job.ProcessingToken), ("@expiry", job.ProcessingExpiresAt?.ToUniversalTime().ToString("O")),("@retry",job.NextAttemptAt?.ToUniversalTime().ToString("O")),("@failures",job.StorageFailures));
        await command.ExecuteNonQueryAsync(cancellationToken);
    }
    public async Task StoreArtifactAsync(string jobId, PrintArtifact artifact, CancellationToken cancellationToken)
    {
        await using var command = Command("INSERT INTO pdf_artifacts VALUES(@id,@key,@type,@size,@sha) ON CONFLICT(print_job_id) DO UPDATE SET object_key=@key,content_type=@type,size=@size,sha256=@sha",
            ("@id", jobId), ("@key", artifact.Key), ("@type", artifact.ContentType), ("@size", artifact.Size), ("@sha", artifact.Sha256));
        await command.ExecuteNonQueryAsync(cancellationToken);
    }
    public async Task<PrintArtifact?> FindArtifactAsync(string jobId, CancellationToken cancellationToken)
    {
        await using var command = Command("SELECT object_key,content_type,size,sha256 FROM pdf_artifacts WHERE print_job_id=@id", ("@id", jobId));
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        return await reader.ReadAsync(cancellationToken) ? new(reader.GetString(0), reader.GetString(1), reader.GetInt64(2), reader.GetString(3)) : null;
    }
}
