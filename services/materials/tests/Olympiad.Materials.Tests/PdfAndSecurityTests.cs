using PdfSharp.Fonts;
using Olympiad.Materials.Application;
using Olympiad.Materials.Domain;
using Olympiad.Materials.Infrastructure.Pdf;
using Olympiad.Materials.Infrastructure.Security;
using Xunit;

namespace Olympiad.Materials.Tests;

public sealed class PdfAndSecurityTests
{
    [Fact] public void SignedPayloadContainsImmutableIdentityAndRejectsTamperingOrOtherKeys()
    {
        var protector = new HmacBlankTokenProtector(new byte[32]);
        var identity = new BlankIdentity("blank", 7, "game", "team", "task", "42", new(ModifierKind.Multiply, 2));
        var token = protector.Protect(identity); Assert.Equal(identity, protector.Unprotect(token));
        Assert.Null(protector.Unprotect(token + "tampered")); Assert.Null(protector.Unprotect("fixture-signed:blank"));
        Assert.Null(new HmacBlankTokenProtector(Enumerable.Repeat((byte)1, 32).ToArray()).Unprotect(token));
    }
    [Fact] public async Task ActualPdfContainsCyrillicTaskTextAndEmbeddedUnicodeFont()
    {
        GlobalFontSettings.FontResolver ??= new UnicodeFontResolver(null);
        var bytes = await new PdfSharpMaterialRenderer().RenderAsync(Sample.Snapshot(), default);
        using var document = UglyToad.PdfPig.PdfDocument.Open(bytes);
        Assert.Equal(2, document.NumberOfPages);
        var text = string.Join("\n", document.GetPages().Select(p => p.Text));
        Assert.Contains("Математическая олимпиада", text); Assert.Contains("Условие: вычислите 2 + 2", text);
        Assert.Contains("Ответ:", text);
        Assert.DoesNotContain("referenceAnswer", text);
        Assert.Contains("/FontFile2", System.Text.Encoding.ASCII.GetString(bytes));
    }
    [Fact] public async Task LongStatementsContinueOnNewPagesWithoutBeingDiscarded()
    {
        GlobalFontSettings.FontResolver ??= new UnicodeFontResolver(null);
        var statement = string.Join(" ", Enumerable.Repeat("Математическое условие", 1200)) + " КОНЕЦ_УСЛОВИЯ";
        var bytes = await new PdfSharpMaterialRenderer().RenderAsync(Sample.Snapshot(statement), default);
        using var document = UglyToad.PdfPig.PdfDocument.Open(bytes);
        Assert.True(document.NumberOfPages > 2);
        Assert.Contains("КОНЕЦ_УСЛОВИЯ", string.Join("\n", document.GetPages().Select(p => p.Text)));
    }
    [Fact]
    public async Task LongAnswerBlankFailsInsteadOfSplittingQrAndAnswerArea()
    {
        GlobalFontSettings.FontResolver ??= new UnicodeFontResolver(null);
        var failure = await Assert.ThrowsAsync<AnswerSheetOverflowException>(() =>
            new PdfSharpMaterialRenderer().RenderAsync(OversizedAnswerSheet(), default));
        Assert.Contains("one A4 page", failure.Message);
    }

    [Fact]
    public async Task OversizedAnswerBlankIsTerminalAndNeverPublishesAPartialPdf()
    {
        GlobalFontSettings.FontResolver ??= new UnicodeFontResolver(null);
        var store = new MemoryTransactions();
        var clock = new StubDependencies();
        var artifacts = new MemoryArtifacts();
        await store.ExecuteAsync(async (session, ct) =>
        {
            await session.PrintJobs.AddAsync(new("oversized", "game", "team", OversizedAnswerSheet()), ct);
            return true;
        }, default);

        var processor = new ProcessPrintJobs(store, new PdfSharpMaterialRenderer(), clock, artifacts);
        Assert.True(await processor.ExecuteNextAsync(default));
        var job = await store.ExecuteAsync((session, ct) => session.PrintJobs.FindAsync("oversized", ct), default);
        Assert.Equal(PrintStatus.Failed, job!.Status);
        Assert.Equal("PDF_ANSWER_SHEET_OVERFLOW", job.Error!.Code);
        Assert.Null(await store.ExecuteAsync((session, ct) => session.PrintJobs.FindArtifactAsync("oversized", ct), default));
        Assert.Empty(await store.ExecuteAsync((session, ct) => session.Outbox.GetPendingAsync(100, ct), default));
        Assert.False(await processor.ExecuteNextAsync(default));
    }

    private static PrintSnapshot OversizedAnswerSheet()
    {
        var teamName = string.Join(" ", Enumerable.Repeat("Длинное название команды математической олимпиады", 35));
        var template = new MaterialTemplate("answer-layout", [
            new(TemplateBlockKind.Qr), new(TemplateBlockKind.Field, Field: TemplateField.TeamName),
            new(TemplateBlockKind.AnswerArea)], [new(TemplateBlockKind.Field, Field: TemplateField.Statement)]);
        return new(template, new Dictionary<string, TemplateValue>(), [new(Sample.Blank(), teamName)], []);
    }
}
