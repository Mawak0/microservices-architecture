using Olympiad.Materials.Application;
using Olympiad.Materials.Domain;
using Olympiad.Materials.Infrastructure.Http;
using Olympiad.Materials.Infrastructure.Pdf;
using Olympiad.Materials.Infrastructure.Security;
using PdfSharp.Fonts;
using PdfSharp.Pdf.IO;
using Xunit;

namespace Olympiad.Materials.Tests;

public sealed class TournamentPdfTests
{
    private sealed class Plan : IPrintProgramme
    {
        public PrintProgramme Programme = new("tour", [new("game", "team")]);
        public Task<PrintProgramme> GetAsync(string gameId, string teamId, CancellationToken ct) =>
            Task.FromResult(Programme);
    }

    [Fact]
    public async Task ReusesKitIdentitiesAndFailsClosedBeforeRendering()
    {
        var deps = new StubDependencies();
        var db = new MemoryTransactions();
        var source = new Plan();
        var selected = new GameTeam("game", "team");
        var actor = Sample.Admin().Actor;
        GlobalFontSettings.FontResolver ??= new UnicodeFontResolver(null);
        var pdf = new TournamentPdf(source, db, new(deps, deps, deps, deps, db), new PdfSharpMaterialRenderer());
        var allowed = new HashSet<string> { "game" };
        Task<byte[]> Read() => pdf.ExecuteAsync(actor, selected, "tour", allowed, default);
        await Assert.ThrowsAsync<AccessDeniedException>(() =>
            pdf.ExecuteAsync(new("observer", ["observer"]), selected, "tour", allowed, default));
        Assert.Equal("KIT_NOT_READY", (await Assert.ThrowsAsync<DomainException>(Read)).Code);
        var issue = new PrepareKit(deps, deps, db, new HmacBlankTokenProtector(new byte[32]), deps);
        var kit = await issue.ExecuteAsync(Sample.Admin(), new("game", "team"), default);
        source.Programme = new("tour", [selected, new("other", "other-team")]);
        await Assert.ThrowsAsync<AccessDeniedException>(Read);
        allowed.Add("other");
        Assert.Equal("KIT_NOT_READY", (await Assert.ThrowsAsync<DomainException>(Read)).Code);
        source.Programme = new("tour", [selected, selected]);
        Assert.Equal("INVALID_PROGRAMME", (await Assert.ThrowsAsync<DomainException>(Read)).Code);
        source.Programme = new("tour", [new("game", "wrong")]);
        await Assert.ThrowsAsync<DomainException>(Read);
        source.Programme = new("tour", [selected]);
        using var rendered = PdfReader.Open(new MemoryStream(await Read()), PdfDocumentOpenMode.Import);
        Assert.Equal(5, rendered.PageCount);
        Assert.Equal(kit.Id, (await db.FindForTeamAsync("game", "team", default))!.Id);
        deps.Admitted = false;
        await Assert.ThrowsAsync<DomainException>(Read);
    }

    private sealed class Directory : IGameMaterialsGateway, ITeamAdmissionGateway, ICombinedPdf
    {
        public string[] Printed { get; private set; } = [];

        Task<GameMaterials> IGameMaterialsGateway.GetAsync(string id, CancellationToken ct) =>
            Task.FromResult(new GameMaterials(id, false, 1, 0, false, "layout/v1",
                [new("task", "1")], Sample.Game().TemplateParameters));

        Task<TeamAdmission> ITeamAdmissionGateway.GetAsync(string id, CancellationToken ct) =>
            Task.FromResult(new TeamAdmission(id, id.Split('-')[0], true, "Identical names"));

        public Task<byte[]> RenderAsync(IReadOnlyList<PrintSnapshot> sections, CancellationToken ct)
        {
            Printed = sections.Select(s => Assert.Single(s.Blanks).Blank.QrToken).ToArray();
            return Task.FromResult(Array.Empty<byte>());
        }
    }

    [Fact]
    public async Task OrderAndOriginalQrCodesFollowTheProgrammeEvenForIdenticalTeamNames()
    {
        var directory = new Directory();
        var deps = new StubDependencies();
        var db = new MemoryTransactions();
        var source = new Plan();
        var pdf = new TournamentPdf(source, db, new(directory, directory, deps, deps, db), directory);
        string[] games = ["second", "first", "third"];
        long number = 0;
        foreach (var team in new[] { "red", "blue" })
        foreach (var game in games)
        {
            var id = game + "-" + team;
            await db.AddAsync(new AnswerBlank(id, ++number, game, id, "task", "1", "qr-" + id, null), default);
            await db.AddAsync(new TeamKit("kit-" + id, game, id, 1, 0, false, "layout/v1", [id]), default);
        }
        foreach (var team in new[] { "red", "blue" })
        {
            var entries = games.Select(game => new GameTeam(game, game + "-" + team)).ToArray();
            source.Programme = new("tour", entries);
            await pdf.ExecuteAsync(Sample.Admin().Actor, entries[1], "tour", games.ToHashSet(), default);
            Assert.Equal(entries.Select(entry => "qr-" + entry.TeamId), directory.Printed);
        }
    }

    private sealed class Handler : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.Equal("/games/g/teams/t/print-plan", request.RequestUri!.AbsolutePath);
            return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent("""{"tournamentId":"cup","games":[{"gameId":"g","teamId":"t"}]}""")
            });
        }
    }

    [Fact]
    public async Task RequestsAnOrganizerPlanForTheSelectedTeam()
    {
        using var client = new HttpClient(new Handler()) { BaseAddress = new("http://fixture/") };
        var result = await new HttpPrintProgramme(new DependencyClient(client)).GetAsync("g", "t", default);
        Assert.Equal(new GameTeam("g", "t"), Assert.Single(result.Games));
    }
}
