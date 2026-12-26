namespace Olympiad.Review.Application;

public sealed record CheckPage(IReadOnlyList<CheckView> Items, string? NextCursor)
{
    public const int DefaultLimit = 30;
    public const int MaxLimit = 100;
}

public interface ICheckPageReader
{
    Task<CheckPage> Read(string gameId, long cursor, int limit, DateTimeOffset now, CancellationToken ct);
}

public interface IAssignmentExpiry
{
    int BatchLimit => 50;
    int ReleaseBatch(DateTimeOffset now, CancellationToken ct);
}
