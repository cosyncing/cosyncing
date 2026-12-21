import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// The shared two- or four-column layout for today's activity.
class OverviewUsageFigures extends StatelessWidget {
  /// Creates a responsive group of label/value pairs.
  const OverviewUsageFigures(this.metrics, {super.key});

  /// Values, formatted in the display locale.
  final List<(String, String)> metrics;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final columns = constraints.maxWidth < 720 ? 2 : 4;
      final width = (constraints.maxWidth - (columns - 1) * 16) / columns;
      return Wrap(
        spacing: 16,
        runSpacing: 20,
        children: [
          for (final metric in metrics)
            SizedBox(
              width: width,
              child: _Figure(
                label: metric.$1,
                value: metric.$2,
                fontSize: columns == 2 ? 28 : 32,
              ),
            ),
        ],
      );
    },
  );
}

class _Figure extends StatelessWidget {
  const _Figure({
    required this.label,
    required this.value,
    required this.fontSize,
  });
  final String label;
  final String value;
  final double fontSize;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text(
        label,
        style: Theme.of(
          context,
        ).textTheme.labelMedium?.copyWith(color: context.tokens.textSecondary),
      ),
      const SizedBox(height: 8),
      Text(
        value,
        style: Theme.of(context).textTheme.headlineMedium?.copyWith(
          fontSize: fontSize,
          fontWeight: FontWeight.w400,
          letterSpacing: -1,
          height: 1.25,
          color: context.tokens.textPrimary,
          fontFeatures: const [FontFeature.tabularFigures()],
        ),
      ),
    ],
  );
}
