import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icon';
import { TorrentTable } from './TorrentTable';
import { useTorrentRowActions } from './useTorrentRowActions';
import {
  SEARCH_QUALITY_FILTERS,
  SEARCH_TAG_FILTERS,
  apiGet,
  apiPost,
  applyLiveVerificationMap,
  filterSearchResults,
  getCompletedHashSet,
  getPageNumbers,
  getSearchFilterCounts,
  isDirectTorrentQuery,
  nextSortState,
  normalizeTorrentItems,
  preloadDiscoverPosters,
  resolveDiscoverPosterUrl,
  sortTorrentRows,
} from './lib';

function TitlePosterCard({ card, onSelect }) {
  const [imgFailed, setImgFailed] = useState(false);
  const posterUrl = resolveDiscoverPosterUrl(card.poster);
  const metaParts = [card.year, card.kind || card.genre].filter(Boolean);

  return (
    <button
      type="button"
      className="discover-card"
      onClick={() => onSelect(card)}
      title={`View torrents for ${card.title}${card.year ? ` (${card.year})` : ''}`}
    >
      <div className="discover-poster-wrap">
        {posterUrl && !imgFailed ? (
          <img
            src={posterUrl}
            alt={card.title}
            className="discover-poster"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
          />
        ) : (
          <div className="discover-poster-fallback" aria-hidden="true">
            <span>{card.title}</span>
          </div>
        )}
        <span className="discover-card-cta">
          <Icon name="search" size={12} /> View torrents
        </span>
      </div>
      <div className="discover-card-body">
        <div className="discover-card-title">{card.title}</div>
        {metaParts.length > 0 && <div className="discover-card-meta">{metaParts.join(' · ')}</div>}
      </div>
    </button>
  );
}

function SelectedTitleHeader({ card, canGoBack, onBack }) {
  const [imgFailed, setImgFailed] = useState(false);
  const posterUrl = resolveDiscoverPosterUrl(card.poster);
  const metaParts = [card.year, card.kind || card.genre, card.cast].filter(Boolean);

  return (
    <div className="selected-title-bar">
      <div className="selected-title-main">
        {posterUrl && !imgFailed && (
          <img
            src={posterUrl}
            alt=""
            className="selected-title-thumb"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
          />
        )}
        <div className="selected-title-info">
          <div className="selected-title-name">{card.title}</div>
          {metaParts.length > 0 && <div className="selected-title-meta">{metaParts.join(' · ')}</div>}
        </div>
      </div>
      {canGoBack && (
        <button type="button" className="btn btn-outline btn-sm" onClick={onBack}>
          All titles
        </button>
      )}
    </div>
  );
}

export function SearchPage({
  notify,
  onDownloadAdded,
  initialQuery,
  initialQuerySeq = 0,
  initialTitleCard = null,
  isActive = true,
  downloads = [],
}) {
  const [query, setQuery] = useState(initialQuery || '');
  const [titles, setTitles] = useState([]);
  const [titlesTerm, setTitlesTerm] = useState('');
  const [selectedTitle, setSelectedTitle] = useState(null);
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [titlesLoading, setTitlesLoading] = useState(false);
  const [searchedTerm, setSearchedTerm] = useState('');
  const [torrentsSearched, setTorrentsSearched] = useState(false);
  const [error, setError] = useState('');
  const [sort, setSort] = useState({ key: 'relevance', dir: 'desc' });
  const [source, setSource] = useState('all');
  const [qualityFilter, setQualityFilter] = useState('all');
  const [selectedTags, setSelectedTags] = useState([]);
  const [hideCam, setHideCam] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const activeCompletedHashes = useMemo(() => getCompletedHashSet(downloads), [downloads]);

  const inputRef = useRef(null);
  const tableRef = useRef(null);
  const searchId = useRef(0);
  const searchController = useRef(null);
  const verifyAttemptedRef = useRef(new Set());
  const skipNextQueryEffect = useRef(false);
  const resultId = useRef(0);
  const debounce = useRef(null);

  const { rowState, clearRowState, handleAction } = useTorrentRowActions({
    setItems: setResults,
    generationRef: resultId,
    isActive,
    notify,
    onDownloadAdded,
  });

  const mounted = useRef(false);

  const cancelSearch = useCallback(() => {
    clearTimeout(debounce.current);
    searchController.current?.abort();
    searchId.current += 1;
  }, []);

  const runTorrentSearch = useCallback(async (raw, { keepTitles = false } = {}) => {
    const term = raw.trim();
    cancelSearch();
    if (!term) return;

    const id = searchId.current;
    const controller = new AbortController();
    searchController.current = controller;
    if (!keepTitles) {
      setTitles([]);
      setTitlesTerm('');
    }
    setTitlesLoading(false);
    setLoading(true);
    setError('');
    setTorrentsSearched(false);

    try {
      const data = await apiGet(`/search?q=${encodeURIComponent(term)}`, { signal: controller.signal, timeoutMs: 15000 });
      if (!mounted.current || searchId.current !== id) return;
      if (!Array.isArray(data) || data.some((r) => !r || typeof r.title !== 'string' || typeof r.provider !== 'string')) {
        throw new Error('The server returned invalid search results. Please try again.');
      }
      resultId.current = id;
      verifyAttemptedRef.current = new Set();
      setResults(normalizeTorrentItems(data, id));
      clearRowState();
      setSource('all');
      setQualityFilter('all');
      setSelectedTags([]);
      setHideCam(false);
      setPage(1);
      setSearchedTerm(term);
      setTorrentsSearched(true);
    } catch (err) {
      if (mounted.current && searchId.current === id && !controller.signal.aborted) {
        setError(err.message || 'Could not search. Please try again.');
      }
    } finally {
      if (mounted.current && searchId.current === id) setLoading(false);
    }
  }, [cancelSearch, clearRowState]);

  const runTitleSearch = useCallback(async (raw) => {
    const term = raw.trim();
    cancelSearch();
    if (!term) return;

    setSelectedTitle(null);
    if (isDirectTorrentQuery(term)) {
      await runTorrentSearch(term);
      return;
    }

    const id = searchId.current;
    const controller = new AbortController();
    searchController.current = controller;
    setTitlesLoading(true);
    setLoading(false);
    setResults([]);
    setTorrentsSearched(false);
    setError('');

    try {
      const data = await apiGet(`/search/titles?q=${encodeURIComponent(term)}`, {
        signal: controller.signal,
        timeoutMs: 6000,
      });
      if (!mounted.current || searchId.current !== id) return;
      const cards = Array.isArray(data?.titles) ? data.titles : [];
      if (cards.length > 0 && !data?.direct) {
        preloadDiscoverPosters(cards);
        setTitles(cards);
        setTitlesTerm(term);
        setSearchedTerm(term);
        setTitlesLoading(false);
        return;
      }
    } catch {
      if (!mounted.current || searchId.current !== id || controller.signal.aborted) return;
    }

    // No title poster hits (or direct/offline query): fall straight through to torrent results.
    if (mounted.current && searchId.current === id) {
      setTitles([]);
      setTitlesTerm('');
      setTitlesLoading(false);
      await runTorrentSearch(term);
    }
  }, [cancelSearch, runTorrentSearch]);

  const handleSelectTitle = useCallback((card) => {
    if (!card) return;
    setSelectedTitle(card);
    setResults([]);
    runTorrentSearch(card.searchQuery || card.title, { keepTitles: true });
  }, [runTorrentSearch]);

  const handleBackToTitles = useCallback(() => {
    cancelSearch();
    setSelectedTitle(null);
    setResults([]);
    setTorrentsSearched(false);
    setLoading(false);
    setError('');
  }, [cancelSearch]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelSearch();
    };
  }, [cancelSearch]);

  useEffect(() => {
    if (typeof initialQuery !== 'string') return;
    const trimmed = initialQuery.trim();
    cancelSearch();
    setLoading(false);
    setTitlesLoading(false);
    skipNextQueryEffect.current = true;
    setQuery(trimmed);
    if (!trimmed) {
      resultId.current = searchId.current;
      setTitles([]);
      setTitlesTerm('');
      setSelectedTitle(null);
      setResults([]);
      setSearchedTerm('');
      setTorrentsSearched(false);
      setError('');
      clearRowState();
      setSource('all');
      setQualityFilter('all');
      setSelectedTags([]);
      setPage(1);
    } else if (initialQuerySeq > 0) {
      setTitles([]);
      setTitlesTerm('');
      setSelectedTitle(initialTitleCard || null);
      runTorrentSearch(trimmed);
    }
  }, [initialQuery, initialQuerySeq, initialTitleCard, cancelSearch, clearRowState, runTorrentSearch]);

  // Search titles after user stops typing
  useEffect(() => {
    if (skipNextQueryEffect.current) {
      skipNextQueryEffect.current = false;
      return;
    }
    const term = query.trim();
    cancelSearch();
    setLoading(false);
    setTitlesLoading(false);
    if (term.length < 2) return;
    debounce.current = setTimeout(() => runTitleSearch(term), 280);
    return cancelSearch;
  }, [query, runTitleSearch, cancelSearch]);

  // "/" focuses search field from anywhere on the page
  useEffect(() => {
    const onKey = (e) => {
      const target = e.target;
      const editing = target instanceof Element && (target.closest('input, textarea, select, [role="textbox"], [role="dialog"], dialog') || target.isContentEditable);
      if (isActive && e.key === '/' && !e.defaultPrevented && !e.isComposing &&
        !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !editing && inputRef.current?.offsetParent) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive]);

  const sources = useMemo(() => {
    const set = new Set();
    for (const r of results) {
      if (r.provider) set.add(r.provider);
      if (Array.isArray(r.providers)) {
        for (const p of r.providers) if (p) set.add(p);
      }
    }
    return [...set].sort();
  }, [results]);

  const filterCounts = useMemo(
    () => getSearchFilterCounts(results, { source, quality: qualityFilter, tags: selectedTags, hideDead: true, hideCam }),
    [results, source, qualityFilter, selectedTags, hideCam],
  );

  const qualityPills = useMemo(() => {
    const specific = SEARCH_QUALITY_FILTERS.filter(
      (f) => f.id !== 'all' && (filterCounts.availableQualities[f.id] || qualityFilter === f.id),
    );
    return specific.length > 0 ? [SEARCH_QUALITY_FILTERS[0], ...specific] : [];
  }, [filterCounts, qualityFilter]);

  const tagPills = useMemo(
    () => SEARCH_TAG_FILTERS.filter((f) => filterCounts.tagCounts[f.id] > 0 || selectedTags.includes(f.id)),
    [filterCounts, selectedTags],
  );

  const showHideCamPill = filterCounts.camCount > 0 && (results.length - filterCounts.hiddenDeadCount > filterCounts.camCount || hideCam);

  const hasActiveFilters = source !== 'all' || qualityFilter !== 'all' || selectedTags.length > 0 || hideCam;

  const resetFilters = () => {
    setSource('all');
    setQualityFilter('all');
    setSelectedTags([]);
    setHideCam(false);
    setPage(1);
  };

  const toggleTag = (tagId) => {
    setSelectedTags((prev) => (prev.includes(tagId) ? prev.filter((id) => id !== tagId) : [...prev, tagId]));
    setPage(1);
  };

  const rows = useMemo(() => {
    const filtered = filterSearchResults(results, {
      source,
      quality: qualityFilter,
      tags: selectedTags,
      hideDead: true,
      hideCam,
    });
    return sortTorrentRows(filtered, sort, 'relevance');
  }, [results, sort, source, qualityFilter, selectedTags, hideCam]);

  const totalResults = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalResults / pageSize));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, totalResults);
  const paginatedRows = useMemo(() => rows.slice(startIndex, endIndex), [rows, startIndex, endIndex]);

  // Background live verification for unverified rows when paginating past the initial verified top 50
  useEffect(() => {
    const generation = resultId.current;
    const unverifiedHashes = paginatedRows
      .filter((r) => !r.liveVerified && /^[a-f0-9]{40}$/i.test(r.infoHash || '') && !verifyAttemptedRef.current.has(r.infoHash.toLowerCase()))
      .map((r) => r.infoHash.toLowerCase());
    if (unverifiedHashes.length === 0) return;
    for (const h of unverifiedHashes) verifyAttemptedRef.current.add(h);

    const controller = new AbortController();
    apiPost('/search/verify', { hashes: unverifiedHashes }, { signal: controller.signal, timeoutMs: 4000 })
      .then((res) => {
        if (!mounted.current || resultId.current !== generation || !res?.verified) return;
        setResults((prev) => applyLiveVerificationMap(prev, res.verified));
      })
      .catch(() => {});

    return () => controller.abort();
  }, [paginatedRows]);

  const goToPage = (newPage) => {
    const target = Math.min(Math.max(1, newPage), totalPages);
    setPage(target);
    const prefersReducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    const behavior = prefersReducedMotion ? 'auto' : 'smooth';
    requestAnimationFrame(() => {
      window.scrollTo({ top: 0, left: 0, behavior });
      document.documentElement?.scrollTo({ top: 0, left: 0, behavior });
      document.body?.scrollTo({ top: 0, left: 0, behavior });
    });
  };

  const toggleSort = (key) => {
    setPage(1);
    setSort((prev) => nextSortState(prev, key, 'relevance'));
  };

  const clear = () => {
    cancelSearch();
    resultId.current = searchId.current;
    setQuery('');
    setTitles([]);
    setTitlesTerm('');
    setSelectedTitle(null);
    setResults([]);
    setSearchedTerm('');
    setTorrentsSearched(false);
    setError('');
    clearRowState();
    setSort({ key: 'relevance', dir: 'desc' });
    setSource('all');
    setQualityFilter('all');
    setSelectedTags([]);
    setHideCam(false);
    setPage(1);
    setLoading(false);
    setTitlesLoading(false);
    inputRef.current?.focus();
  };

  const hasResults = results.length > 0;
  const showingTitles = !selectedTitle && !torrentsSearched && !loading && titles.length > 0;
  const isBusy = loading || titlesLoading;

  return (
    <section className="search-page" aria-label="Torrent search">
      <form
        className="searchbar"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          runTitleSearch(query);
        }}
      >
        <div className="searchbar-field">
          <Icon name="search" className="searchbar-icon" />
          <input
            id="search-input"
            ref={inputRef}
            type="search"
            aria-label="Search torrents"
            placeholder="Search movies, shows, or torrents…"
            value={query}
            onChange={(e) => {
              if (!e.target.value) return clear();
              cancelSearch();
              setLoading(false);
              setTitlesLoading(false);
              setError('');
              setQuery(e.target.value);
            }}
            autoFocus={isActive}
            autoComplete="off"
            spellCheck="false"
          />
          {query ? (
            <button type="button" className="icon-btn" onClick={clear} aria-label="Clear search">
              <Icon name="x" size={14} />
            </button>
          ) : (
            <kbd className="kbd">/</kbd>
          )}
        </div>

        <button id="search-submit" type="submit" className="btn btn-primary" disabled={!query.trim() || isBusy}>
          Search
        </button>
      </form>

      {error && <div className="notice notice-error" role="alert">{error}</div>}

      {selectedTitle && (
        <SelectedTitleHeader
          key={selectedTitle.id || selectedTitle.title}
          card={selectedTitle}
          canGoBack={titles.length > 0}
          onBack={handleBackToTitles}
        />
      )}

      {showingTitles ? (
        <div className="search-titles-step">
          <div className="toolbar">
            <span className="toolbar-summary" role="status">
              {titles.length} title{titles.length === 1 ? '' : 's'} matching “{titlesTerm}” · Select one to view torrents
            </span>
            <div className="toolbar-actions">
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => runTorrentSearch(titlesTerm, { keepTitles: true })}
              >
                Search torrents directly
              </button>
            </div>
          </div>

          <div className="discover-poster-grid">
            {titles.map((card) => (
              <TitlePosterCard
                key={card.id}
                card={card}
                onSelect={handleSelectTitle}
              />
            ))}
          </div>
        </div>
      ) : hasResults ? (
        <>
          <div className="toolbar">
            <span className="toolbar-summary" role="status">
              {loading
                ? 'Searching…'
                : totalResults > pageSize
                ? `Showing ${startIndex + 1}–${endIndex} of ${totalResults} results for “${searchedTerm}”`
                : `${totalResults} result${totalResults === 1 ? '' : 's'} for “${searchedTerm}”`}
            </span>
            <div className="toolbar-actions">
              {!selectedTitle && titles.length > 0 && (
                <button type="button" className="btn btn-outline btn-sm" onClick={handleBackToTitles}>
                  Show titles
                </button>
              )}
              {hasActiveFilters && (
                <button type="button" className="btn btn-outline btn-sm search-filter-reset" onClick={resetFilters}>
                  Reset filters
                </button>
              )}
              {sources.length > 1 && (
                <label className="select-wrap">
                  <span className="sr-only">Filter by source</span>
                  <select
                    id="source-filter"
                    value={source}
                    onChange={(e) => {
                      setSource(e.target.value);
                      setPage(1);
                    }}
                  >
                    <option value="all">All sources ({sources.length})</option>
                    {sources.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {(results.length > 20 || totalResults > 20) && (
                <label className="select-wrap">
                  <span className="sr-only">Results per page</span>
                  <select
                    id="page-size-select"
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                  >
                    <option value={20}>20 / page</option>
                    <option value={25}>25 / page</option>
                    <option value={50}>50 / page</option>
                    <option value={100}>100 / page</option>
                  </select>
                </label>
              )}
            </div>
          </div>

          {(qualityPills.length > 0 || tagPills.length > 0 || showHideCamPill) && (
            <div className="search-filters" role="region" aria-label="Filter search results">
              {qualityPills.length > 0 && (
                <div className="search-filter-row">
                  <div className="segmented quality-segmented" role="group" aria-label="Quality filter">
                    {qualityPills.map((f) => {
                      const active = qualityFilter === f.id;
                      return (
                        <button
                          key={f.id}
                          type="button"
                          className={`segment quality-segment ${active ? 'is-active' : ''}`}
                          aria-pressed={active}
                          onClick={() => {
                            setQualityFilter(active && f.id !== 'all' ? 'all' : f.id);
                            setPage(1);
                          }}
                        >
                          <span>{f.label}</span>
                          <span className="segment-count">{filterCounts.qualityCounts[f.id]}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {(tagPills.length > 0 || showHideCamPill) && (
                <div className="search-filter-row" role="group" aria-label="Release tag filters">
                  {showHideCamPill && (
                    <button
                      type="button"
                      className={`filter-pill ${hideCam ? 'is-active' : ''}`}
                      aria-pressed={hideCam}
                      onClick={() => {
                        setHideCam((v) => !v);
                        setPage(1);
                      }}
                      title="Hide CAM, HDCAM, TS, and telesync theater recordings"
                    >
                      <span>No CAM / TS</span>
                      <span className="filter-pill-count">{filterCounts.camCount}</span>
                    </button>
                  )}
                  {tagPills.map((f) => {
                    const active = selectedTags.includes(f.id);
                    return (
                      <button
                        key={f.id}
                        type="button"
                        className={`filter-pill ${active ? 'is-active' : ''}`}
                        aria-pressed={active}
                        onClick={() => toggleTag(f.id)}
                      >
                        <span>{f.label}</span>
                        <span className="filter-pill-count">{filterCounts.tagCounts[f.id]}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <TorrentTable
            rows={paginatedRows}
            sort={sort}
            onToggleSort={toggleSort}
            rowState={rowState}
            onAction={handleAction}
            activeCompletedHashes={activeCompletedHashes}
            loading={loading}
            tableRef={tableRef}
            emptyView={
              <div className="empty empty-filtered">
                <p>
                  {hasActiveFilters
                    ? 'No results match the current filters.'
                    : `No active torrents found for “${searchedTerm}”.`}
                </p>
                {hasActiveFilters && (
                  <button type="button" className="btn btn-outline btn-sm" onClick={resetFilters}>
                    Reset filters
                  </button>
                )}
              </div>
            }
          />

          {totalPages > 1 && (
            <nav className="pagination" aria-label="Search results pagination">
              <button
                type="button"
                className="btn btn-outline btn-sm pagination-btn pagination-prev"
                onClick={() => goToPage(currentPage - 1)}
                disabled={currentPage === 1}
                aria-label="Previous page"
              >
                Previous
              </button>
              <div className="pagination-pages">
                {getPageNumbers(currentPage, totalPages).map((p, idx) =>
                  typeof p === 'number' ? (
                    <button
                      key={`page-${p}`}
                      type="button"
                      className={`pagination-page ${p === currentPage ? 'is-active' : ''}`}
                      onClick={() => goToPage(p)}
                      aria-label={`Page ${p}`}
                      aria-current={p === currentPage ? 'page' : undefined}
                    >
                      {p}
                    </button>
                  ) : (
                    <span key={`ellipsis-${idx}`} className="pagination-ellipsis" aria-hidden="true">
                      &hellip;
                    </span>
                  )
                )}
              </div>
              <button
                type="button"
                className="btn btn-outline btn-sm pagination-btn pagination-next"
                onClick={() => goToPage(currentPage + 1)}
                disabled={currentPage === totalPages}
                aria-label="Next page"
              >
                Next
              </button>
            </nav>
          )}
        </>
      ) : isBusy ? (
        <p className="empty" role="status">
          {titlesLoading ? 'Finding titles…' : `Searching torrents for “${selectedTitle ? selectedTitle.title : query.trim()}”…`}
        </p>
      ) : !error && torrentsSearched && searchedTerm && query.trim() ? (
        <div className="empty-block" role="status">
          <p>No active torrents found for “{searchedTerm}”.</p>
          {selectedTitle && titles.length > 0 && (
            <button type="button" className="btn btn-outline btn-sm" onClick={handleBackToTitles}>
              Back to all titles
            </button>
          )}
        </div>
      ) : (
        !error && (
          <p className="empty">
            Search for a movie, show, or torrent name.
          </p>
        )
      )}
    </section>
  );
}
