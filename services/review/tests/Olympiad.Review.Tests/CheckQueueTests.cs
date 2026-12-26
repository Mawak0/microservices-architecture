using System.Text.Json;
using Npgsql;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class CheckQueueTests
{
    private static readonly DateTimeOffset Now = DomainTests.Now;

    [Fact]
    public async Task ReadOnlyPagesHideExpiredLeasesWithoutTouchingRowsOrBlockingWriters()
    {
        var connectionString = TestDatabase.For(Guid.NewGuid().ToString());
        var database = new PostgresDatabase(connectionString);
        database.Initialize();
        var check = DomainTests.Check("first");
        check.Claim("actor", "expired", Now, TimeSpan.FromMinutes(1), false);
        var appeal = DomainTests.Checked();
        appeal.OpenAppeal();
        appeal.Claim("actor", "appeal", Now, TimeSpan.FromMinutes(1), true);
        var active = DomainTests.Check("active");
        active.Claim("actor", "live", Now, TimeSpan.FromMinutes(3), false);
        await new NpgsqlTransactions(database).Run<int>(null, session =>
        {
            session.Checks.Save(check);
            session.Checks.Save(AnswerCheck.Create("other", DomainTests.Receipt("other") with { GameId = "other" }, "4"));
            session.Checks.Save(appeal);
            session.Checks.Save(active);
            for (var i = 0; i < 30; i++) session.Checks.Save(DomainTests.Check($"extra-{i}"));
            return new(0);
        }, default);

        var readOnly = new NpgsqlConnectionStringBuilder(connectionString) { Options = "-c default_transaction_read_only=on" };
        var reader = new CheckPageReader(new PostgresDatabase(readOnly.ConnectionString));
        using var writer = database.Open();
        using var transaction = writer.BeginTransaction();
        using var locked = new NpgsqlCommand("SELECT id FROM checks WHERE id='first' FOR UPDATE", writer, transaction);
        Assert.Equal("first", locked.ExecuteScalar());
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var atExpiry = Now.AddMinutes(1);
        var first = await reader.Read("game", 0, CheckPage.DefaultLimit, atExpiry, timeout.Token);
        Assert.Equal(30, first.Items.Count);
        Assert.Equal("pending", first.Items[0].Status);
        Assert.Equal("appeal-pending", first.Items[1].Status);
        Assert.All(first.Items.Take(2), item => { Assert.Null(item.AssignedTo); Assert.Null(item.Lease); });
        Assert.Equal("live", first.Items[2].Lease!.Token);
        var last = await reader.Read("game", long.Parse(first.NextCursor!), 3, atExpiry, timeout.Token);
        Assert.Null(last.NextCursor);
        Assert.Equal(new[] { "extra-27", "extra-28", "extra-29" }, last.Items.Select(x => x.Id));

        var expiry = new AssignmentExpiry(database);
        Assert.Equal(1, expiry.ReleaseBatch(atExpiry, timeout.Token));
        transaction.Commit();
        var tx = new NpgsqlTransactions(database);
        await tx.Run<int>(null, s =>
        {
            Assert.Equal("expired", s.Check(check.Id).Assignment!.Token);
            Assert.Equal(CheckStage.AppealPending, s.Check(appeal.Id).Stage);
            Assert.Equal("live", s.Check(active.Id).Assignment!.Token);
            return new(0);
        }, default);
        Assert.Equal(1, expiry.ReleaseBatch(atExpiry, timeout.Token));
        Assert.Equal(0, expiry.ReleaseBatch(atExpiry, timeout.Token));
        var freed = (await tx.Run<CheckSnapshot>(null, s => new(s.Check(check.Id).Snapshot()), default)).Value;
        Assert.Null(freed.Assignment);
        Assert.Equal("expired", Assert.Single(freed.PreviousAssignments).Token);
    }

    [Fact]
    public async Task ExpiryIsBoundedAndSkipsRenewedAssignments()
    {
        var database = new PostgresDatabase(TestDatabase.For(Guid.NewGuid().ToString()));
        database.Initialize();
        var tx = new NpgsqlTransactions(database);
        await tx.Run<int>(null, s =>
        {
            for (var i = 0; i < AssignmentExpiry.BatchSize + 2; i++)
            {
                var check = DomainTests.Check($"case-{i}");
                check.Claim("actor", $"lease-{i}", Now, TimeSpan.FromSeconds(30), false);
                s.Checks.Save(check);
            }
            return new(0);
        }, default);
        await tx.Run<int>(null, s =>
        {
            var renewed = s.Check("case-0");
            renewed.Renew("actor", "lease-0", Now.AddSeconds(15), TimeSpan.FromMinutes(1));
            s.Checks.Save(renewed);
            return new(0);
        }, default);
        var expiry = new AssignmentExpiry(database);
        Assert.Equal(AssignmentExpiry.BatchSize, expiry.ReleaseBatch(Now.AddSeconds(30), default));
        Assert.Equal(1, expiry.ReleaseBatch(Now.AddSeconds(30), default));
        Assert.Equal(0, expiry.ReleaseBatch(Now.AddSeconds(30), default));
        Assert.Equal(1, expiry.ReleaseBatch(Now.AddSeconds(75), default));
    }

    [Fact]
    public void UpgradeFindsLeasesWrittenBeforeTheExpiryIndexExisted()
    {
        var database = new PostgresDatabase(TestDatabase.For(Guid.NewGuid().ToString()));
        var check = DomainTests.Check();
        check.Claim("actor", "old", Now, TimeSpan.FromSeconds(30), false);
        using var connection = database.Open();
        using var seed = new NpgsqlCommand("""
            CREATE TABLE checks (id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE, game_id TEXT NOT NULL,
                snapshot TEXT NOT NULL, arrival_order BIGINT GENERATED ALWAYS AS IDENTITY);
            INSERT INTO checks(id,receipt_id,game_id,snapshot) VALUES (@id,@receipt,'game',@snapshot);
            """, connection);
        seed.Parameters.AddWithValue("id", check.Id);
        seed.Parameters.AddWithValue("receipt", check.Receipt.Id);
        seed.Parameters.AddWithValue("snapshot", JsonSerializer.Serialize(check.Snapshot(), new JsonSerializerOptions(JsonSerializerDefaults.Web)));
        seed.ExecuteNonQuery();
        database.Initialize();
        database.Initialize();
        Assert.Equal(1, new AssignmentExpiry(database).ReleaseBatch(Now.AddSeconds(30), default));
    }
}
