using Npgsql;
using Olympiad.Materials.Application;
using Olympiad.Materials.Domain;
using System.Text.Json;

namespace Olympiad.Materials.Infrastructure.Persistence;

internal sealed class PostgresIdempotencyRepository(NpgsqlConnection connection, NpgsqlTransaction transaction)
    : PostgresRepository(connection, transaction), IIdempotencyRepository
{
    public async Task<IdempotencyRecord?> FindAsync(string scope, string key, CancellationToken cancellationToken)
    {
        await using var command = Command("SELECT fingerprint,resource_ids_json,submitted_print_status FROM idempotency WHERE scope=@scope AND key=@key", ("@scope", scope), ("@key", key));
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken)) return null;
        return new(scope, key, reader.GetString(0), JsonSerializer.Deserialize<string[]>(reader.GetString(1)) ?? throw new InvalidDataException("Missing replay references."),
            reader.IsDBNull(2) ? null : Enum.Parse<PrintStatus>(reader.GetString(2)));
    }
    public async Task AddAsync(IdempotencyRecord record, CancellationToken cancellationToken)
    {
        await using var command = Command("INSERT INTO idempotency(scope,key,fingerprint,resource_ids_json,submitted_print_status) VALUES(@scope,@key,@fingerprint,@resources,@status)", ("@scope", record.Scope), ("@key", record.Key),
            ("@fingerprint", record.Fingerprint), ("@resources", JsonSerializer.Serialize(record.ResourceIds)),
            ("@status", record.SubmittedPrintStatus?.ToString()));
        await command.ExecuteNonQueryAsync(cancellationToken);
    }
}
internal sealed class PostgresOutboxRepository(NpgsqlConnection connection, NpgsqlTransaction transaction)
    : PostgresRepository(connection, transaction), IOutboxRepository
{
    public async Task AddAsync(MaterialEvent message, CancellationToken cancellationToken)
    {
        // Allocate arrival_order only after preceding transactions inserting
        // events for the same game/aggregate have committed.
        await using (var aggregateLock = Command("SELECT pg_advisory_xact_lock(hashtext('materials-outbox:' || @game),hashtext(@aggregate))",
            ("@game", message.GameId), ("@aggregate", message.AggregateId)))
            await aggregateLock.ExecuteNonQueryAsync(cancellationToken);
        await using var command = Command("INSERT INTO outbox(event_id,message_json) VALUES(@id,@json)", ("@id", message.EventId), ("@json", JsonSerializer.Serialize(message)));
        await command.ExecuteNonQueryAsync(cancellationToken);
    }
    public async Task<IReadOnlyList<MaterialEvent>> GetPendingAsync(int limit, CancellationToken cancellationToken)
    {
        var messages = new List<MaterialEvent>();
        await using var command = Command("SELECT message_json FROM outbox WHERE delivered=0 ORDER BY arrival_order LIMIT @limit", ("@limit", limit));
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken)) messages.Add(JsonSerializer.Deserialize<MaterialEvent>(reader.GetString(0)) ?? throw new InvalidDataException("Missing event data."));
        return messages.AsReadOnly();
    }
    public async Task<OutboxDelivery?> ClaimNextAsync(string workerToken, DateTimeOffset now, DateTimeOffset leaseUntil, CancellationToken cancellationToken)
    {
        await using var command = Command("""
            WITH candidate AS (
                SELECT pending.event_id FROM outbox pending
                WHERE pending.delivered=0 AND pending.available_at<=@now
                    AND (pending.lease_until IS NULL OR pending.lease_until<=@now)
                    AND NOT EXISTS (
                        SELECT 1 FROM outbox preceding
                        WHERE preceding.delivered=0 AND preceding.game_id=pending.game_id
                          AND preceding.aggregate_id=pending.aggregate_id AND preceding.arrival_order<pending.arrival_order
                    )
                ORDER BY pending.arrival_order LIMIT 1 FOR UPDATE OF pending SKIP LOCKED
            )
            UPDATE outbox AS claimed SET worker_token=@worker,lease_until=@lease,attempts=claimed.attempts+1
            FROM candidate WHERE claimed.event_id=candidate.event_id
            RETURNING claimed.message_json,claimed.attempts
            """, ("@now", now.UtcDateTime), ("@worker", workerToken), ("@lease", leaseUntil.UtcDateTime));
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken)) return null;
        var message = JsonSerializer.Deserialize<MaterialEvent>(reader.GetString(0)) ?? throw new InvalidDataException("Missing event data.");
        return new(message, workerToken, reader.GetInt32(1));
    }
    public async Task<bool> CompleteAsync(string eventId, string workerToken, DateTimeOffset now, CancellationToken cancellationToken)
    {
        await using var command = Command("""
            UPDATE outbox SET delivered=1,worker_token=NULL,lease_until=NULL
            WHERE event_id=@id AND delivered=0 AND worker_token=@worker AND lease_until>@now
            """, ("@id", eventId), ("@worker", workerToken), ("@now", now.UtcDateTime));
        return await command.ExecuteNonQueryAsync(cancellationToken) == 1;
    }
    public async Task<bool> RetryAsync(string eventId, string workerToken, DateTimeOffset now, DateTimeOffset retryAt, CancellationToken cancellationToken)
    {
        await using var command = Command("""
            UPDATE outbox SET available_at=@retry,worker_token=NULL,lease_until=NULL
            WHERE event_id=@id AND delivered=0 AND worker_token=@worker AND lease_until>@now
            """, ("@id", eventId), ("@worker", workerToken), ("@now", now.UtcDateTime), ("@retry", retryAt.UtcDateTime));
        return await command.ExecuteNonQueryAsync(cancellationToken) == 1;
    }
}
