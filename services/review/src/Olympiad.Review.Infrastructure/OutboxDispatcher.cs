using System.Runtime.ExceptionServices;
using Npgsql;
using Olympiad.Review.Application;

namespace Olympiad.Review.Infrastructure;

/// <summary>At-least-once publication with durable retry, fenced claims and per-case ordering.</summary>
public sealed class OutboxDispatcher(PostgresDatabase database, IEventPublisher publisher,
    TimeProvider? timeProvider = null) : IOutboxDelivery
{
    private readonly TimeProvider time = timeProvider ?? TimeProvider.System;
    // Longer than the HTTP transport timeout. An abandoned claim is recoverable after this lease.
    private static readonly TimeSpan Lease = TimeSpan.FromSeconds(30);

    public async Task<int> Drain(CancellationToken cancellationToken)
    {
        var published = 0;
        ExceptionDispatchInfo? firstFailure = null;
        for (var attempt = 0; attempt < 100; attempt++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var delivery = await Claim(cancellationToken);
            if (delivery is null) break;
            try
            {
                await publisher.Publish(EventSerialization.Deserialize(delivery.Message), cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                // A stopped worker cannot know whether its request was accepted. Keep the claim
                // until expiry; every subsequent attempt uses exactly the same committed event ID.
                throw;
            }
            catch (Exception error)
            {
                var seconds = Math.Min(60, 1 << Math.Min(delivery.Attempts - 1, 6));
                await Finish(delivery, time.GetUtcNow().AddSeconds(seconds), cancellationToken, error.GetType().Name);
                firstFailure ??= ExceptionDispatchInfo.Capture(error);
                continue;
            }
            if (await Finish(delivery, null, cancellationToken)) published++;
        }
        // Report a failed delivery to the existing background logger only after giving all
        // other eligible cases a chance to make progress.
        firstFailure?.Throw();
        return published;
    }

    internal const string ClaimSql = """
            WITH candidate AS (
                -- One indexed head for new work and one for due retries. Neither
                -- can starve the other under continuous load. Locks end at statement commit.
                SELECT head.event_id FROM (VALUES (true),(false)) lane(fresh)
                CROSS JOIN LATERAL (
                    SELECT o.event_id, o.arrival_order FROM outbox o
                    WHERE o.published=0 AND (GREATEST(o.available_at,o.lease_until)='-infinity')=lane.fresh
                      AND GREATEST(o.available_at,o.lease_until)<=@now
                      AND CASE WHEN o.case_id IS NULL THEN
                        -- A game barrier waits for the first earlier event of any kind.
                        (SELECT p.arrival_order FROM outbox p WHERE p.published=0 AND p.game_id=o.game_id
                         ORDER BY p.arrival_order LIMIT 1) = o.arrival_order
                      ELSE
                        (SELECT p.arrival_order FROM outbox p WHERE p.published=0 AND p.game_id=o.game_id
                           AND p.case_id=o.case_id ORDER BY p.arrival_order LIMIT 1) = o.arrival_order
                        AND NOT EXISTS (
                            SELECT 1 FROM outbox p WHERE p.published=0 AND p.game_id=o.game_id
                              AND p.case_id IS NULL AND p.arrival_order<o.arrival_order
                        )
                      END
                    ORDER BY GREATEST(o.available_at,o.lease_until), o.arrival_order LIMIT 1 FOR UPDATE OF o SKIP LOCKED
                ) head
                ORDER BY head.arrival_order LIMIT 1
            )
            UPDATE outbox o
            SET worker_token=@worker, lease_until=@lease, attempts=LEAST(o.attempts+1,30)
            FROM candidate c WHERE o.event_id=c.event_id
            RETURNING o.event_id,o.message,o.attempts
            """;

    private async Task<Delivery?> Claim(CancellationToken ct)
    {
        var now = time.GetUtcNow();
        var worker = Guid.NewGuid();
        await using var connection = await database.Store.OpenAsync(ct);
        // A single statement claims one ready head-of-line row, even with concurrent replicas.
        // A null case_id is a game-wide barrier: all earlier game events must be acknowledged
        // before AllChecksCompleted, and no later game event can overtake it.
        await using var command = new NpgsqlCommand(ClaimSql, connection);
        command.Parameters.AddWithValue("now", now);
        command.Parameters.AddWithValue("lease", now + Lease);
        command.Parameters.AddWithValue("worker", worker);
        await using var reader = await command.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct)
            ? new(reader.GetString(0), reader.GetString(1), worker, reader.GetInt32(2))
            : null;
    }

    private async Task<bool> Finish(Delivery delivery, DateTimeOffset? retryAt, CancellationToken ct, string? failure = null)
    {
        await using var connection = await database.Store.OpenAsync(ct);
        // Once another worker reclaims a lease, neither a late success nor a late failure
        // from the original worker is allowed to modify the replacement claim.
        await using var command = new NpgsqlCommand(retryAt is { }
            ? """
                UPDATE outbox SET available_at=@retry,last_failure=@failure,worker_token=NULL,lease_until=NULL
                WHERE event_id=@id AND published=0 AND worker_token=@worker
                """
            : """
                UPDATE outbox SET published=1,last_failure=NULL,worker_token=NULL,lease_until=NULL
                WHERE event_id=@id AND published=0 AND worker_token=@worker
                """, connection);
        command.Parameters.AddWithValue("id", delivery.EventId);
        command.Parameters.AddWithValue("worker", delivery.Worker);
        if (retryAt is { } retry)
        {
            command.Parameters.AddWithValue("retry", retry);
            command.Parameters.AddWithValue("failure", failure!);
        }
        return await command.ExecuteNonQueryAsync(ct) == 1;
    }

    private sealed record Delivery(string EventId, string Message, Guid Worker, int Attempts);
}
