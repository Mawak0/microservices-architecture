namespace Olympiad.Review.Application;
public sealed class CheckQueries(ITransactions transactions, IClock clock)
{
    public async Task<CheckView> Get(string id, CancellationToken cancellationToken)
    {
        return (await transactions.RunAsync<CheckView>(null, async s =>
        {
            var check = s.CheckForUpdate(id);
            var now = await clock.Now(cancellationToken);
            if (check.Expire(now)) s.Checks.Save(check);
            return new(CheckView.From(check));
        }, cancellationToken)).Value;
    }
    public async Task<IReadOnlyList<CheckView>> List(string gameId, CancellationToken cancellationToken)
    {
        return (await transactions.RunAsync<IReadOnlyList<CheckView>>(null, async s =>
        {
            var checks = s.Checks.ForGame(gameId);
            var now = await clock.Now(cancellationToken);
            foreach (var check in checks) if (check.Expire(now)) s.Checks.Save(check);
            return new(checks.Select(CheckView.From).ToArray());
        }, cancellationToken)).Value;
    }
}
