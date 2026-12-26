using Olympiad.Materials.Domain;

namespace Olympiad.Materials.Application;

public sealed record GameTeam(string GameId, string TeamId);
public sealed record PrintProgramme(string TournamentId, IReadOnlyList<GameTeam> Games);

public interface IPrintProgramme
{
    Task<PrintProgramme> GetAsync(string gameId, string teamId, CancellationToken ct);
}

public interface ICombinedPdf
{
    Task<byte[]> RenderAsync(IReadOnlyList<PrintSnapshot> sections, CancellationToken ct);
}

public sealed class TournamentPdf(IPrintProgramme organizer, IMaterialsTransactions transactions,
    CreatePrintJob printing, ICombinedPdf renderer)
{
    public async Task<byte[]> ExecuteAsync(Actor actor, GameTeam selected, string tournamentId,
        IReadOnlySet<string> allowedGames, CancellationToken ct)
    {
        actor.Require(MaterialPermission.Prepare);
        // Freeze the organizer's ordered programme once. Names and client-provided mappings are not identities.
        var plan = await organizer.GetAsync(selected.GameId, selected.TeamId, ct);
        if (plan.TournamentId != tournamentId || plan.Games is not { Count: > 0 and <= 40 } ||
            plan.Games.Any(g => g is null || string.IsNullOrWhiteSpace(g.GameId) || string.IsNullOrWhiteSpace(g.TeamId)) ||
            !plan.Games.Contains(selected) || plan.Games.Select(g => g.GameId).Distinct().Count() != plan.Games.Count)
            throw new DomainException("INVALID_PROGRAMME", "Inconsistent tournament programme.");
        if (plan.Games.Any(g => !allowedGames.Contains(g.GameId))) throw new AccessDeniedException();

        var kits = await transactions.ExecuteAsync(async (session, token) =>
        {
            var result = new List<TeamKit>();
            foreach (var entry in plan.Games)
            {
                var kit = await session.Kits.FindForTeamAsync(entry.GameId, entry.TeamId, token);
                if (kit is null) throw new DomainException("KIT_NOT_READY", "Prepare all team kits first.");
                result.Add(kit);
            }
            return result;
        }, ct);
        if (kits.Sum(k => (long)k.AnswerBlankCount + (k.TaskCardsShared ? 0 : k.TaskCardCount)) > 1000)
            throw new DomainException("PRINT_LIMIT", "Too many sheets for one combined PDF.");

        var sections = new List<PrintSnapshot>();
        foreach (var kit in kits)
        {
            ct.ThrowIfCancellationRequested();
            var snapshot = await printing.DescribeAsync(new(kit.GameId, kit.TeamId, [], [], kit.Id), ct);
            sections.Add(snapshot);
        }
        try { return await renderer.RenderAsync(sections, ct); }
        catch (AnswerSheetOverflowException ex) { throw new DomainException("ANSWER_SHEET_OVERFLOW", ex.Message); }
    }
}
