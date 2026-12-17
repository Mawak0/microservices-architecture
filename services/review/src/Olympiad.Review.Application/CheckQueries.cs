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
}
