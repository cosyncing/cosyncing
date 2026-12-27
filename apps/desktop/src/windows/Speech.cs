using System;
using System.Globalization;
using System.Speech.Recognition;
using System.Text;

// A single invocation either lists availability or recognizes one phrase.
// Nothing is written to disk. The desktop host owns cancellation and timeout.
internal static class Speech
{
    private static int Main(string[] args)
    {
        if (args.Length != 2 || (args[0] != "check" && args[0] != "dictate")) return 1;
        try
        {
            RecognizerInfo voice = null;
            foreach (var candidate in SpeechRecognitionEngine.InstalledRecognizers())
            {
                if (candidate.Culture.TwoLetterISOLanguageName != args[1]) continue;
                voice = candidate;
                break;
            }
            if (args[0] == "check")
            {
                Console.WriteLine(voice == null ? "missing" : "installed");
                return 0;
            }
            if (voice == null) return 2;

            using (var engine = new SpeechRecognitionEngine(voice))
            {
                engine.LoadGrammar(new DictationGrammar());
                engine.AudioLevelUpdated += delegate(object sender, AudioLevelUpdatedEventArgs e)
                {
                    Console.WriteLine(e.AudioLevel.ToString(CultureInfo.InvariantCulture));
                };
                engine.SetInputToDefaultAudioDevice();
                var result = engine.Recognize(TimeSpan.FromSeconds(8));
                if (result != null)
                {
                    // One ASCII line regardless of the console code page or embedded newlines.
                    Console.WriteLine("text " + Convert.ToBase64String(Encoding.UTF8.GetBytes(result.Text)));
                }
            }
            return 0;
        }
        catch (Exception)
        {
            // Keep device names, installation paths and transcript details private.
            return args[0] == "check" ? 12 : 3;
        }
    }
}
