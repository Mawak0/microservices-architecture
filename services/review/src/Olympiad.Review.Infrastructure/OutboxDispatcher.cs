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
                await Finish(delivery, time.GetUtcNow().AddSeconds(seconds), cancellationToken);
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

    private async Task<Delivery?> Claim(CancellationToken ct)
    {
        var now = time.GetUtcNow();
        var worker = Guid.NewGuid();
        await using var connection = await database.Store.OpenAsync(ct);
        // A single statement claims one ready head-of-line row, even with concurrent replicas.
        // A null case_id is a game-wide barrier: all earlier game events must be acknowledged
        // before AllChecksCompleted, and no later game event can overtake it.
        await using var command = new NpgsqlCommand("""
            WITH candidate AS (
                SELECT o.event_id FROM outbox o
                WHERE o.published=0 AND o.available_at<=@now
                  AND (o.lease_until IS NULL OR o.lease_until<=@now)
                  AND NOT EXISTS (
                    SELECT 1 FROM outbox p WHERE p.published=0 AND p.game_id=o.game_id
                      AND p.arrival_order<o.arrival_order AND p.case_id IS NULL
                  )
                  AND (
                    (o.case_id IS NOT NULL AND NOT EXISTS (
                        SELECT 1 FROM outbox p WHERE p.published=0 AND p.game_id=o.game_id
                          AND p.arrival_order<o.arrival_order AND p.case_id=o.case_id
                    ))
                    OR (o.case_id IS NULL AND NOT EXISTS (
                        SELECT 1 FROM outbox p WHERE p.published=0 AND p.game_id=o.game_id
                          AND p.arrival_order<o.arrival_order
                    ))
                  )
                ORDER BY o.arrival_order LIMIT 1 FOR UPDATE OF o SKIP LOCKED
            )
            UPDATE outbox o
            SET worker_token=@worker, lease_until=@lease, attempts=LEAST(o.attempts+1,30)
            FROM candidate c WHERE o.event_id=c.event_id
            RETURNING o.event_id,o.message,o.attempts
            """, connection);
        command.Parameters.AddWithValue("now", now);
        command.Parameters.AddWithValue("lease", now + Lease);
        command.Parameters.AddWithValue("worker", worker);
        await using var reader = await command.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct)
            ? new(reader.GetString(0), reader.GetString(1), worker, reader.GetInt32(2))
            : null;
    }

    private async Task<bool> Finish(Delivery delivery, DateTimeOffset? retryAt, CancellationToken ct)
    {
        await using var connection = await database.Store.OpenAsync(ct);
        // Once another worker reclaims a lease, neither a late success nor a late failure
        // from the original worker is allowed to modify the replacement claim.
        await using var command = new NpgsqlCommand(retryAt is { }
            ? """
                UPDATE outbox SET available_at=@retry,worker_token=NULL,lease_until=NULL
                WHERE event_id=@id AND published=0 AND worker_token=@worker
                """
            : """
                UPDATE outbox SET published=1,worker_token=NULL,lease_until=NULL
                WHERE event_id=@id AND published=0 AND worker_token=@worker
                """, connection);
        command.Parameters.AddWithValue("id", delivery.EventId);
        command.Parameters.AddWithValue("worker", delivery.Worker);
        if (retryAt is { } retry) command.Parameters.AddWithValue("retry", retry);
        return await command.ExecuteNonQueryAsync(ct) == 1;
    }

    private sealed record Delivery(string EventId, string Message, Guid Worker, int Attempts);
}
