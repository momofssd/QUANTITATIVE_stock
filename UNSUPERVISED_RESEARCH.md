# Entry signal research

Run from the project root with Python 3.11 or later. The runner imports the project's settings, historical market data client and bar parser. It uses the Alpaca data endpoint only. Keep the existing credentials in the root .env file.

~~~powershell
python -m pip install -r requirements-research.txt
python test_unsupervised_ml.py --help
python test_unsupervised_ml.py --end 2026-12-12
python -m pytest -q research_tests
~~~

The example reproduces the original data cutoff. Omitting --end uses yesterday in New York. The cache is keyed by ticker, feed, adjustment, timeframe, requested length and cutoff. Use --refresh to replace a cached snapshot. Revisions by the vendor may change subsequent results. Point --output at a different directory to keep an earlier experiment. New runs replace the named outputs, including any previous qualified model in that directory.

## How to read the report

Open unsupervised_results/backtest_report.html in a browser. Plotly is embedded. Tables show decimal returns. The seven CSVs hold the underlying observations, trades, profiles, folds, comparison and qualification metrics. The JSON file records parameters, calendar boundaries, history coverage and benchmark results.

- The strategy uses daily bars by default. The other supported intervals are 1, 5, 15 and 30 minutes within the XNYS trading schedule. Suspended trading or missing bars can leave fewer eligible signals. An unavailable symbol or missing last session stops the run and records the issue in the JSON file.
- SPY is always the market reference. The default final reserve is XLP, XLY and XLU. Use at least four development symbols and one reserve. A permanent training core of at least two symbols provides common early observations to align cluster identities across folds. The other development symbols rotate out of fitting and validation. No reserved symbols enter selection.
- An expanding training prefix starts at 30% of development history. The remaining 70% forms five disjoint validation and subsequent test pairs in a 4 to 3 time ratio. A gap of max(10, holding period) bars keeps labels inside each partition. The last 20% of the usable calendar span is excluded from development.
- Each fit selects at most 30 features with pairwise absolute training correlation below 0.90. Robust-scaled inputs are clipped to six scaled units and optionally projected with PCA. K-Means uses the lowest inertia and diagonal GMM uses the highest converged likelihood bound among seeded starts. ARI measures agreement between initializations.
- The fold screen requires training sample size, positive train and validation expectancy, profit factor on both, average adjusted Rand index of at least 0.4 and a training overlap score of at least 0.15. The validation pick ranks screened configurations with sufficient occupied time blocks by the unadjusted lower bound, stability and trade count. Fold tables show all screened configurations for diagnosis. No pick means the validation selector stays in cash that fold. Per-configuration diagnostics remain available for the pooled tests.
- Qualification is stricter. It combines all validation entries and separately checks screened subsequent tests on seen and rotating unseen tickers. Each pooled series must pass the applicable event count, profit factor, breadth and corrected lower bound. Testing uses one-sided Bonferroni correction across three pooled series for every candidate cluster. At least five occupied blocks and five expected draws in the corrected tail are necessary. A single cluster count cannot establish neighboring-count stability.
- Breadth requires two positive tickers, no ticker or fold contributing more than half of gross positive event contributions, no trade contributing 20% or more, and positive results after any one such contributor is removed. The candidate must be screened and positive in at least 70% of subsequent seen-symbol folds. At least half of adjacent configurations must have a matched cluster with overlap of 0.15 or higher and positive validation and subsequent expectancy.
- Selection ranks passing clusters by adjusted bounds, fold consistency, unseen evidence, neighboring counts, initialization stability, drawdown and events. A final development-only refit uses the first 90% of development history and rechecks the screen on its last 10%. Only a passing refit produces qualified_model.joblib. The bundle stores the schema, scaler, clipping rule, optional PCA, model, raw accepted IDs, aligned qualification and configuration. Load only trusted joblib files.
- Entries sharing a timestamp count once. Events from different dates can still be dependent. Block inference is approximate. Conditional on passing development, the final test is descriptive and never changes the fitted model. Reusing it for tuning would invalidate its holdout interpretation.

The ticker-specific strategy is a diagnostic with the same per-symbol cash allocation and fold screen. Its smaller training universe cannot support the cross-ticker qualification rules. It has no model for reserved tickers. A zero-trade shared strategy implies zero frequency-matched random trades. There is no estimate of live performance in that case.


