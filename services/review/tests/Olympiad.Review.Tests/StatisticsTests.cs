using Npgsql;
using Olympiad.Persistence.Postgres;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class StatisticsTests
{
    [Fact]
    public async Task ExistingSingleCounterUpgradesOnceAndIndependentRowsDoNotWaitForOneTask()
    {
        var cs = TestDatabase.For(Guid.NewGuid().ToString());
        var db = new PostgresDatabase(cs);
        using var stream = typeof(PostgresDatabase).Assembly.GetManifestResourceStream(
            "Olympiad.Review.Infrastructure.PersistenceSchema.sql")!;
        var schema = await new StreamReader(stream).ReadToEndAsync();
        var old = schema[..schema.IndexOf("-- Online-compatible", StringComparison.Ordinal)];
        await new PostgresStore(cs).InitializeAsync(old + """
            CREATE TABLE task_totals(game_id text, task_id text, attempts bigint, decided bigint,
                correct bigint, PRIMARY KEY(game_id,task_id));
            """, default);
        var tx = new NpgsqlTransactions(db);
        await tx.Run<int>(null, s =>
        {
            s.Checks.Save(DomainTests.Check("first"));
            s.Checks.Save(DomainTests.Check("second"));
            return new(0);
        }, default);
        db.Initialize();
        db.Initialize();
        using var c = db.Open();
        using var hold = c.BeginTransaction();
        using var pin = new NpgsqlCommand("SELECT bucket FROM task_total_parts WHERE bucket=1 FOR UPDATE", c, hold);
        Assert.Equal((short)1, pin.ExecuteScalar());
        using var other = db.Open();
        using var remove = new NpgsqlCommand("SET lock_timeout='2s'; DELETE FROM checks WHERE arrival_order=2", other);
        Assert.Equal(1, remove.ExecuteNonQuery());
        hold.Rollback();
        var totals = Assert.Single(await new TaskStatisticsReader(db).Read("game", null, default));
        Assert.Equal(1, totals.Attempts);
    }

    [Fact]
    public async Task EarlierWriterAndNewReaderAgreeAcrossRollbackRetryAndCorrection()
    {
        var connection = TestDatabase.For(Guid.NewGuid().ToString());
        var db = new PostgresDatabase(connection);
        using var stream = typeof(PostgresDatabase).Assembly.GetManifestResourceStream(
            "Olympiad.Review.Infrastructure.PersistenceSchema.sql")!;
        var schema = await new StreamReader(stream).ReadToEndAsync();
        var legacy = schema[..schema.IndexOf("-- Online-compatible", StringComparison.Ordinal)];
        var migrator = new PostgresStore(connection);
        await migrator.InitializeAsync(legacy, default);
        var tx = new NpgsqlTransactions(db);
        Task Save(AnswerCheck check) => tx.Run<int>(null, session =>
        {
            session.Checks.Save(check);
            return new(1);
        }, default);
        AnswerCheck Make(string id) => AnswerCheck.Create(id,
            DomainTests.Receipt(id) with { GameId = "game", TaskId = "task", TeamId = "same" }, "4");
        var first = Make("one");
        var now = DomainTests.Now;
        first.Claim("jury", "token", now, TimeSpan.FromMinutes(1), false);
        first.Record(Verdict.Correct, "jury", "token", now);
        await Save(first);

        await Assert.ThrowsAsync<PostgresException>(() =>
            migrator.InitializeAsync(schema + "\nSELECT 1 / 0;", default));
        using (var c = db.Open())
        using (var cmd = new NpgsqlCommand("SELECT to_regclass('task_totals') IS NULL AND (SELECT count(*) FROM checks)=1", c))
            Assert.Equal(true, cmd.ExecuteScalar());

        var second = Make("two");
        await Save(second);
        db.Initialize();
        var reader = new TaskStatisticsReader(db);
        async Task<TaskStatistics> Stats() => Assert.Single(await reader.Read("game", null, default));
        var pending = await Stats();
        Assert.Equal(1, pending.Pending);
        Assert.Equal(.5m, pending.SuccessRate);
        Assert.Empty(await reader.Read("another", null, default));
        Assert.Equal(0m, Assert.Single(await reader.Read("game", "unused", default)).SuccessRate);

        // A rolling rollback starts the previous schema initializer on the upgraded database.
        await migrator.InitializeAsync(legacy, default);
        second.Claim("jury", "other", now, TimeSpan.FromMinutes(1), false);
        second.Record(Verdict.Incorrect, "jury", "other", now);
        await Save(second);
        await Save(second);
        Assert.Equal(new TaskStatistics("task", 2, 2, 1), await Stats());
        second.Correct(Verdict.Correct, "admin", now, "correction");
        await Save(second);
        db.Initialize();
        Assert.Equal(new TaskStatistics("task", 2, 2, 2), await Stats());
        Assert.Equal(1m, (await Stats()).SuccessRate);
    }
}
