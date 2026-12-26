using System.Text.Json;
using Npgsql;
using Olympiad.Materials.Application;
using Xunit;

namespace Olympiad.Materials.Tests;

public sealed class OutboxDeliveryTests
{
    private static readonly DateTimeOffset Start = new(2026, 10, 14, 12, 0, 0, TimeSpan.Zero);

    private static MaterialEvent Message(string id, string aggregate, string game = "game") =>
        new(id, "KitPrepared", Start, aggregate, game, "team", KitId: aggregate);

    private static async Task Seed(IMaterialsTransactions store, params MaterialEvent[] messages) =>
        await store.ExecuteAsync(async (s, ct) =>
        {
            foreach (var message in messages) await s.Outbox.AddAsync(message, ct);
            return true;
        }, default);

    private static Task<OutboxDelivery?> Claim(IMaterialsTransactions store, string token, DateTimeOffset now) =>
        store.ExecuteAsync((s, ct) => s.Outbox.ClaimNextAsync(token, now, now.AddSeconds(30), ct), default);

    private static Task<bool> Complete(IMaterialsTransactions store, string id, string token, DateTimeOffset now) =>
        store.ExecuteAsync((s, ct) => s.Outbox.CompleteAsync(id, token, now, ct), default);

    private static Task<bool> Retry(IMaterialsTransactions store, string id, string token, DateTimeOffset now) =>
        store.ExecuteAsync((s, ct) => s.Outbox.RetryAsync(id, token, now, now.AddSeconds(1), ct), default);

    private static async Task<string[]> Pending(IMaterialsTransactions store) =>
        (await store.ExecuteAsync((s, ct) => s.Outbox.GetPendingAsync(100, ct), default))
        .Select(e => e.EventId).ToArray();

    [Theory] [InlineData(false)] [InlineData(true)]
    public async Task FailedEventDoesNotBlockOtherAggregatesAndRetriesDurablyInOrder(bool postgres)
    {
        await using var fixture = new RepositoryFixture();
        var store = await fixture.CreateAsync(postgres);
        var clock = new ManualTimeProvider(Start);
        var first = Message("first", "kit");
        await Seed(store, first, Message("later", "kit"),
            Message("another-aggregate", "other-kit"), Message("another-game", "kit", "second-game"));
        var publisher = new RecordingPublisher();
        publisher.FailedEvents.Add(first.EventId);
        var processor = new PublishOutbox(store, publisher, clock);

        await Assert.ThrowsAsync<DependencyUnavailableException>(() => processor.ExecuteAsync(default));
        Assert.Equal(["first", "another-aggregate", "another-game"], publisher.Attempts.Select(e => e.EventId));
        Assert.Equal(["first", "later"], await Pending(store));

        // Recreate the real PostgreSQL adapter and use case, as on restart.
        // The retry date and original event ID must survive both.
        if (postgres) store = await fixture.CreateAsync(true);
        processor = new PublishOutbox(store, publisher, clock);
        clock.Advance(TimeSpan.FromMilliseconds(249));
        Assert.Equal(0, await processor.ExecuteAsync(default));
        clock.Advance(TimeSpan.FromMilliseconds(1));
        await Assert.ThrowsAsync<DependencyUnavailableException>(() => processor.ExecuteAsync(default));
        Assert.Equal(first, publisher.Attempts[^1]);

        publisher.FailedEvents.Clear();
        clock.Advance(TimeSpan.FromMilliseconds(499));
        Assert.Equal(0, await processor.ExecuteAsync(default));
        clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal(2, await processor.ExecuteAsync(default));
        Assert.Equal(["first", "another-aggregate", "another-game", "first", "first", "later"],
            publisher.Attempts.Select(e => e.EventId));
        Assert.All(publisher.Attempts.Where(e => e.EventId == first.EventId), e => Assert.Equal(first, e));
        Assert.Empty(await Pending(store));
        Assert.Equal(0, await processor.ExecuteAsync(default));
    }

    [Theory] [InlineData(false)] [InlineData(true)]
    public async Task ExpiredAndReplacedClaimCannotCompleteOrRescheduleAnEvent(bool postgres)
    {
        await using var fixture = new RepositoryFixture();
        var store = await fixture.CreateAsync(postgres);
        await Seed(store, Message("first", "kit"), Message("later", "kit"), Message("independent", "other-kit"));
        var first = await Claim(store, "expired", Start);
        Assert.NotNull(first); Assert.Equal("first", first.Event.EventId); Assert.Equal(1, first.Attempt);
        var independent = await Claim(store, "independent-token", Start);
        Assert.NotNull(independent); Assert.Equal("independent", independent.Event.EventId);
        Assert.True(await Complete(store, "independent", "independent-token", Start));
        Assert.Null(await Claim(store, "unavailable", Start.AddSeconds(29)));

        var expiredAt = Start.AddSeconds(30);
        Assert.False(await Complete(store, "first", "expired", expiredAt));
        Assert.False(await Retry(store, "first", "expired", expiredAt));
        var replacement = await Claim(store, "replacement", expiredAt);
        Assert.NotNull(replacement); Assert.Equal("first", replacement.Event.EventId); Assert.Equal(2, replacement.Attempt);
        Assert.False(await Complete(store, "first", "expired", expiredAt));
        Assert.False(await Retry(store, "first", "expired", expiredAt));
        Assert.True(await Retry(store, "first", "replacement", expiredAt));
        Assert.Null(await Claim(store, "too-early", expiredAt.AddMilliseconds(999)));

        var retryAt = expiredAt.AddSeconds(1);
        var third = await Claim(store, "third", retryAt);
        Assert.NotNull(third); Assert.Equal("first", third.Event.EventId); Assert.Equal(3, third.Attempt);
        Assert.False(await Complete(store, "first", "replacement", retryAt));
        Assert.True(await Complete(store, "first", "third", retryAt));
        var later = await Claim(store, "later-token", retryAt);
        Assert.NotNull(later); Assert.Equal("later", later.Event.EventId);
        Assert.True(await Complete(store, "later", "later-token", retryAt));
        Assert.Empty(await Pending(store));
    }

    [Fact]
    public async Task ParallelPostgresWorkersClaimIndependentEventsExactlyOnce()
    {
        await using var fixture = new RepositoryFixture();
        var store = await fixture.CreateAsync(true);
        await Seed(store, Message("first", "kit"), Message("later", "kit"),
            Message("other-1", "kit-1"), Message("other-2", "kit-2"), Message("other-3", "kit-3"));
        var claims = await Task.WhenAll(Enumerable.Range(0, 4).Select(i => Claim(store, $"worker-{i}", Start)));
        Assert.All(claims, claim => Assert.NotNull(claim));
        Assert.Equal(4, claims.Select(claim => claim!.Event.EventId).Distinct().Count());
        Assert.DoesNotContain(claims, claim => claim!.Event.EventId == "later");
        Assert.Null(await Claim(store, "unavailable", Start));
        var first = Assert.Single(claims, claim => claim!.Event.EventId == "first")!;
        Assert.True(await Complete(store, "first", first.WorkerToken, Start));
        Assert.Equal("later", (await Claim(store, "later-token", Start))?.Event.EventId);
    }

    [Fact]
    public async Task RetryBackoffIncreasesButIsBounded()
    {
        var store = new MemoryTransactions();
        var clock = new ManualTimeProvider(Start);
        var publisher = new RecordingPublisher { Unavailable = true };
        await Seed(store, Message("first", "kit"));
        var processor = new PublishOutbox(store, publisher, clock);
        foreach (var delay in new[] { 250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000 })
        {
            await Assert.ThrowsAsync<DependencyUnavailableException>(() => processor.ExecuteAsync(default));
            clock.Advance(TimeSpan.FromMilliseconds(delay - 1));
            Assert.Equal(0, await processor.ExecuteAsync(default));
            clock.Advance(TimeSpan.FromMilliseconds(1));
        }
        publisher.Unavailable = false;
        Assert.Equal(1, await processor.ExecuteAsync(default));
        Assert.Equal(11, publisher.Attempts.Count);
        Assert.Empty(await Pending(store));
    }

    [Fact]
    public async Task LegacyPostgresOutboxSchemaMigratesWithoutLosingPendingOrDeliveredEvents()
    {
        await using var fixture = new RepositoryFixture();
        var pending = Message("pending", "kit");
        await using (var connection = new NpgsqlConnection(fixture.ConnectionString))
        {
            await connection.OpenAsync();
            await using var command = connection.CreateCommand();
            command.CommandText = """
                CREATE TABLE outbox(event_id TEXT PRIMARY KEY,message_json TEXT NOT NULL,
                    delivered INTEGER NOT NULL DEFAULT 0,arrival_order BIGINT GENERATED ALWAYS AS IDENTITY);
                INSERT INTO outbox(event_id,message_json,delivered) VALUES('delivered',@delivered,1),('pending',@pending,0);
                """;
            command.Parameters.AddWithValue("@delivered", JsonSerializer.Serialize(Message("delivered", "kit")));
            command.Parameters.AddWithValue("@pending", JsonSerializer.Serialize(pending));
            await command.ExecuteNonQueryAsync();
        }
        var store = await fixture.CreateAsync(true);
        await Seed(store, Message("later", "kit"));
        var first = await Claim(store, "first-token", Start);
        Assert.NotNull(first); Assert.Equal(pending, first.Event);
        Assert.True(await Retry(store, "pending", "first-token", Start));
        // Applying the upgrade again must retain retry state as well.
        store = await fixture.CreateAsync(true);
        Assert.Equal(["pending", "later"], await Pending(store));
        Assert.Null(await Claim(store, "too-early", Start));
        var retryAt = Start.AddSeconds(1);
        var second = await Claim(store, "second-token", retryAt);
        Assert.NotNull(second); Assert.Equal(pending, second.Event); Assert.Equal(2, second.Attempt);
        Assert.True(await Complete(store, "pending", "second-token", retryAt));
        Assert.Equal("later", (await Claim(store, "later-token", retryAt))?.Event.EventId);
    }
}
