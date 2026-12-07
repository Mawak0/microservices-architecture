using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class AppealAvailabilityTests
{
    [Fact]
    public async Task PublicationBetweenProfileReadAndAvailabilityReadDisallowsAppeal()
    {
        var database = new PostgresDatabase(TestDatabase.For("availability-" + Guid.NewGuid()));
        database.Initialize();
        var tx = new NpgsqlTransactions(database);
        var check = DomainTests.Checked();
        var deadline = DomainTests.Now.AddMinutes(1);
        var profile = DomainTests.Game(appeals: true) with { AppealDeadline = deadline };
        await tx.Run<int>(null, s =>
        {
            s.Checks.Save(check);
            s.Quotas.Save(new("game", 1));
            var completion = s.Completions.Get("game");
            completion.Receive(1, [check.Receipt.Id], 1);
            s.Completions.Save(completion);
            return new(0);
        }, default);
        var games = new Games(profile);
        var publisher = new ReviewCompletion(tx, games, new Clock(deadline.AddSeconds(1)));
        var availability = new AppealAvailability(tx, games,
            new Clock(deadline.AddSeconds(-1), async () => Assert.True((await publisher.Get("game", default)).Complete)),
            new AppealEligibility());
        var result = await availability.Get(check.Id, default);
        Assert.False(result.Allowed);
        Assert.Equal("REVIEW_FINALIZED", result.Code);
        Assert.Equal(1, result.Remaining);
    }

    private sealed class Games(GameProfile value) : IGameProfiles
    {
        public Task<GameProfile> Get(string id, CancellationToken ct) => Task.FromResult(value);
    }
    private sealed class Clock(DateTimeOffset value, Func<Task>? before = null) : IClock
    {
        public async Task<DateTimeOffset> Now(CancellationToken ct)
        {
            if (before is not null) await before();
            return value;
        }
    }
}
