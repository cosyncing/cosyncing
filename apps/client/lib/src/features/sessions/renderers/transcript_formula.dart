part of 'message_renderer_registry.dart';

/// Whether a browser has the fonts of formulas, or null while that is about to
/// be known.
final ValueNotifier<bool?> _formulaFonts = ValueNotifier(null);
bool _formulaFontsAsked = false;

/// Loads the fonts of formulas in a browser, with the first formula.
///
/// Elsewhere a font loads when it is used. A browser would load all of them at
/// every start, so its build lists them apart (`build-web-cache.ts`).
Future<void> _loadFormulaFonts() async {
  if (_formulaFontsAsked) return;
  _formulaFontsAsked = true;
  // A slow server must not leave a gap where the formula stands.
  final patience = Timer(
    const Duration(seconds: 5),
    () => _formulaFonts.value = false,
  );
  try {
    // Not loadString: that one would remember a failure.
    final list = await rootBundle.load('FormulaFonts.json');
    final families = jsonDecode(utf8.decode(Uint8List.sublistView(list)));
    await Future.wait([
      for (final family in (families as List).cast<Map<String, dynamic>>())
        (() {
          final loader = FontLoader(family['family'] as String);
          for (final font
              in (family['fonts'] as List).cast<Map<String, dynamic>>()) {
            loader.addFont(rootBundle.load(font['asset'] as String));
          }
          return loader.load();
        })(),
    ]);
    _formulaFonts.value = true;
  } on Object {
    // Without a connection the next formula asks again. A development build
    // has no such list and starts with the fonts.
    _formulaFonts.value = !kReleaseMode;
    _formulaFontsAsked = false;
  } finally {
    patience.cancel();
  }
}

/// A formula, or its text as written when it cannot be read.
class _Formula extends StatelessWidget {
  /// A formula on a line of its own, a little further in than the text.
  const _Formula({
    required this.tex,
    required this.written,
    required this.style,
  }) : inline = false,
       display = true;

  /// A formula within a line of text.
  const _Formula.inline({
    required this.tex,
    required this.written,
    required this.style,
    required this.display,
  }) : inline = true;

  /// The LaTeX alone.
  final String tex;

  /// The formula with its marks: what is copied.
  final String written;

  /// The style of the text around it.
  final TextStyle style;

  /// Whether it shares its line with text.
  final bool inline;

  /// Whether fractions and sums get their full height.
  final bool display;

  @override
  Widget build(BuildContext context) {
    final source = Text(written, style: style);
    // The scale of the text is already on what stands inside it.
    final asWritten = inline
        ? MediaQuery.withNoTextScaling(child: source)
        : source;
    final formula = Math.tex(
      tex,
      mathStyle: display ? MathStyle.display : MathStyle.text,
      textStyle: style,
      settings: const TexParserSettings(maxExpand: 300, strict: Strict.error),
      onErrorFallback: (_) => source,
    );
    if (formula.parseError != null) return asWritten;
    if (kIsWeb) unawaited(_loadFormulaFonts());
    // What can be selected is the source, unseen behind the formula and as
    // large as it: glyphs placed one by one have no text to copy.
    final drawn = Semantics(
      label: written,
      excludeSemantics: true,
      child: Stack(
        children: [
          Positioned.fill(
            child: _WithoutBaseline(
              child: FittedBox(
                fit: BoxFit.fill,
                child: Text(
                  written,
                  softWrap: false,
                  style: style.copyWith(color: Colors.transparent),
                ),
              ),
            ),
          ),
          IgnorePointer(child: _MeasuredFormula(child: formula)),
        ],
      ),
    );
    return !kIsWeb
        ? _placed(drawn)
        : ValueListenableBuilder(
            valueListenable: _formulaFonts,
            builder: (context, fonts, _) => switch (fonts) {
              // The room it needs is known without the fonts.
              null => _placed(Opacity(opacity: 0, child: drawn)),
              true => _placed(drawn),
              false => asWritten,
            },
          );
  }

  Widget _placed(Widget drawn) {
    return inline
        ? MediaQuery.withNoTextScaling(
            child: FittedBox(fit: BoxFit.scaleDown, child: drawn),
          )
        // It has to start where the text does. Left of a scroll view, the
        // pointer counts as before it, and a selection could not start in
        // the text below.
        : SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
            child: drawn,
          );
  }
}

/// Keeps [child] from moving the line it stands behind.
class _WithoutBaseline extends SingleChildRenderObjectWidget {
  const _WithoutBaseline({required super.child});

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderWithoutBaseline();
}

class _RenderWithoutBaseline extends RenderProxyBox {
  @override
  double? computeDistanceToActualBaseline(TextBaseline baseline) => null;

  @override
  double? computeDryBaseline(
    BoxConstraints constraints,
    TextBaseline baseline,
  ) => null;
}

/// Says before layout where the baseline of a formula is, which a table asks
/// of all it holds and the formula cannot answer. Only the width it gets this
/// way counts there, so the lower edge will do.
class _MeasuredFormula extends SingleChildRenderObjectWidget {
  const _MeasuredFormula({required super.child});

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderMeasuredFormula();
}

class _RenderMeasuredFormula extends RenderProxyBox {
  @override
  double? computeDryBaseline(
    BoxConstraints constraints,
    TextBaseline baseline,
  ) => child?.getDryLayout(constraints).height;
}
