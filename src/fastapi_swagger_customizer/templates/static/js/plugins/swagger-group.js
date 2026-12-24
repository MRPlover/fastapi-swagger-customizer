/**
 * Обработчик для группировки тегов с точками в Swagger UI
 *
 * Исправления:
 *  - Вложенные группы ищутся по data-original-tag (полное имя),
 *    а не по data-tag (который не меняем — чтобы Swagger UI не сбрасывал).
 *  - Отображение (span.textContent, link.href) меняется только
 *    для тегов, которые реально перемещены в контейнер.
 *  - processAllLevels использует data-original-tag для определения
 *    вложенности на каждом уровне.
 */
(function() {
    'use strict';

    const containerRegistry = new Map();
    let isProcessing = false;
    let pendingRerun = false;
    let observer = null;
    let observerTarget = null;
    let debounceTimer = null;

    // ---------- Утилиты ----------

    function debounce(fn, ms) {
        return function() {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(fn, ms);
        };
    }

    const ARROW_SVG = `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" class="arrow" width="20" height="20" aria-hidden="true" focusable="false">
            <path fill="currentColor" d="M 17.418 14.908 C 17.69 15.176 18.127 15.176 18.397 14.908 C 18.667 14.64 18.668 14.207 18.397 13.939 L 10.489 6.109 C 10.219 5.841 9.782 5.841 9.51 6.109 L 1.602 13.939 C 1.332 14.207 1.332 14.64 1.602 14.908 C 1.873 15.176 2.311 15.176 2.581 14.908 L 10 7.767 L 17.418 14.908 Z"></path>
        </svg>`;

    function makeExpandButton(isNested) {
        const button = document.createElement('button');
        button.setAttribute('aria-expanded', 'true');
        button.className = 'expand-operation';
        button.title = 'Collapse operation';
        if (isNested) {
            button.style.cssText = 'background:none!important;border:none!important;cursor:pointer!important;padding:0 5px!important;opacity:.6!important';
        }
        button.innerHTML = ARROW_SVG;
        return button;
    }

    function makeCount(text, isNested) {
        const count = document.createElement('small');
        count.textContent = ` ${text}`;
        count.style.cssText = `font-size:${isNested ? 11 : 12}px;color:#999;margin-left:4px;`;
        return count;
    }

    function attachToggle(section, header, button) {
        header.addEventListener('click', function(e) {
            e.stopPropagation();
            const isOpen = section.classList.contains('is-open');
            const contentEl = section.querySelector('.no-margin');
            const arrow = this.querySelector('.arrow');

            if (isOpen) {
                section.classList.remove('is-open');
                if (contentEl) contentEl.style.display = 'none';
                this.setAttribute('data-is-open', 'false');
                button.setAttribute('aria-expanded', 'false');
                if (arrow) arrow.style.transform = 'rotate(0deg)';
            } else {
                section.classList.add('is-open');
                if (contentEl) contentEl.style.display = 'block';
                this.setAttribute('data-is-open', 'true');
                button.setAttribute('aria-expanded', 'true');
                if (arrow) arrow.style.transform = 'rotate(180deg)';
            }
        });
    }

    function directChildren(parent, predicate) {
        const result = [];
        for (let node = parent.firstElementChild; node; node = node.nextElementSibling) {
            if (!predicate || predicate(node)) result.push(node);
        }
        return result;
    }

    function isTagSection(node) {
        return node.classList && node.classList.contains('opblock-tag-section');
    }

    function cssEscape(str) {
        if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(str);
        return str.replace(/["\\]/g, '\\$&');
    }

    function safeInsertBefore(parent, newNode, refNode) {
        if (!parent || !newNode) return false;
        if (newNode.parentNode === parent) return true;
        if (!refNode || refNode.parentNode !== parent) {
            parent.appendChild(newNode);
            return true;
        }
        parent.insertBefore(newNode, refNode);
        return true;
    }

    // Полное имя тега (оригинал). Если data-original-tag установлен —
    // берём его, иначе data-tag.
    function getOriginalTagName(tagEl) {
        return tagEl.getAttribute('data-original-tag') || tagEl.getAttribute('data-tag') || '';
    }

    // ---------- Создание / преобразование контейнеров ----------

    function createContainer(fullPath, displayName, tags, isNested) {
        const container = document.createElement('div');
        container.className = 'opblock-tag-section is-open';
        container.dataset.prefix = fullPath;
        container.dataset.fullPath = fullPath;

        const header = document.createElement('h3');
        header.className = 'opblock-tag no-desc';
        header.id = `operations-tag-${fullPath.replace(/\./g, '_')}`;
        header.setAttribute('data-tag', fullPath);
        header.setAttribute('data-original-tag', fullPath);
        header.setAttribute('data-full-path', fullPath);
        header.setAttribute('data-is-open', 'true');
        if (isNested) {
            header.style.cssText = 'font-size:14px!important;padding:5px 0!important;margin:0!important;background:none!important;border:none!important';
        }

        const link = document.createElement('a');
        link.className = 'nostyle';
        link.href = `#/${displayName}`;
        const span = document.createElement('span');
        span.textContent = displayName;
        link.appendChild(span);

        const count = makeCount(tags.length, isNested);
        const button = makeExpandButton(isNested);

        header.appendChild(link);
        header.appendChild(count);
        header.appendChild(button);
        container.appendChild(header);

        const content = document.createElement('div');
        content.className = 'no-margin';
        if (isNested) {
            content.style.cssText = 'margin-left:30px!important;border-left:2px solid #e0e0e0!important;padding-left:15px!important';
        }

        const tagsContainer = document.createElement('div');
        tagsContainer.className = 'operation-tag-content';
        content.appendChild(tagsContainer);
        container.appendChild(content);

        attachToggle(container, header, button);
        containerRegistry.set(fullPath, container);
        return container;
    }

    function convertOrdinaryToContainer(section, tagEl, fullPath, displayName, tags, isNested) {
        section.dataset.prefix = fullPath;
        section.dataset.fullPath = fullPath;

        if (!tagEl.getAttribute('data-original-tag')) {
            tagEl.setAttribute('data-original-tag', tagEl.getAttribute('data-tag') || fullPath);
        }
        tagEl.setAttribute('data-full-path', fullPath);

        let count = tagEl.querySelector('small');
        if (count) {
            count.textContent = ` ${tags.length}`;
        } else {
            count = makeCount(tags.length, isNested);
            tagEl.appendChild(count);
        }

        let content = section.querySelector('.no-margin');
        if (!content) {
            content = document.createElement('div');
            content.className = 'no-margin';
            section.appendChild(content);
        }
        if (isNested) {
            content.style.cssText = 'margin-left:30px!important;border-left:2px solid #e0e0e0!important;padding-left:15px!important';
        }

        let tagsContainer = content.querySelector('.operation-tag-content');
        if (!tagsContainer) {
            tagsContainer = document.createElement('div');
            tagsContainer.className = 'operation-tag-content';
            content.appendChild(tagsContainer);
        }

        let button = tagEl.querySelector('.expand-operation');
        if (!button) {
            button = makeExpandButton(isNested);
            tagEl.appendChild(button);
        }

        section.classList.add('is-open');
        tagEl.setAttribute('data-is-open', 'true');

        const link = tagEl.querySelector('a.nostyle');
        if (link) {
            link.href = `#/${displayName}`;
            const span = link.querySelector('span');
            if (span) span.textContent = displayName;
        }

        attachToggle(section, tagEl, button);
        containerRegistry.set(fullPath, section);
        return section;
    }

    // ---------- Перемещение тегов в контейнер (батч) ----------
    // ВАЖНО: data-tag НЕ переименовываем. Отображение меняем только
    // для перемещённых тегов. data-original-tag сохраняет полное имя.

    function moveTagsIntoContainer(tags, container) {
        const targetContent = container.querySelector('.operation-tag-content');
        if (!targetContent) return;

        const fragment = document.createDocumentFragment();
        for (let i = 0; i < tags.length; i++) {
            const tag = tags[i];

            // Сохраняем полное имя (один раз)
            if (!tag.tagEl.getAttribute('data-original-tag')) {
                tag.tagEl.setAttribute('data-original-tag', tag.name);
            }

            // Отображаемое имя — без первого сегмента
            const displayName = tag.parts.slice(1).join('.');

            // data-full-path — для навигации (не трогает Swagger UI)
            tag.tagEl.setAttribute('data-full-path', tag.name);

            // data-tag НЕ трогаем — оставляем полное имя с точкой,
            // чтобы Swagger UI не "сбрасывал" его при перерисовке.

            const link = tag.tagEl.querySelector('a.nostyle');
            if (link) {
                link.href = `#/${displayName}`;
                const span = link.querySelector('span');
                if (span) span.textContent = displayName;
            }

            fragment.appendChild(tag.section);
        }
        targetContent.appendChild(fragment);
    }

    // ---------- Проверка "есть ли необработанные теги" ----------

    function hasUnprocessedDotTags() {
        const tags = document.querySelectorAll('.opblock-tag');
        for (let i = 0; i < tags.length; i++) {
            const el = tags[i];
            const tagName = el.getAttribute('data-tag');
            if (!tagName || tagName.indexOf('.') === -1) continue;
            if (el.getAttribute('data-full-path')) continue;
            const section = el.closest('.opblock-tag-section');
            if (section && section.dataset.prefix) continue;
            return true;
        }
        return false;
    }

    // ---------- Основная обработка ----------

    function processTags() {
        if (isProcessing) {
            pendingRerun = true;
            return;
        }

        const tagSections = document.querySelectorAll('.opblock-tag-section');
        if (tagSections.length === 0) {
            setTimeout(processTags, 50);
            return;
        }

        isProcessing = true;
        pendingRerun = false;
        if (observer) observer.disconnect();

        try {
            // 1. Собираем все теги с точками, которые ещё не обработаны
            const tagsWithDots = [];
            tagSections.forEach(section => {
                const tagEl = section.querySelector('.opblock-tag');
                if (!tagEl) return;

                if (tagEl.getAttribute('data-full-path')) return;

                const tagName = tagEl.getAttribute('data-tag');
                if (!tagName || tagName.indexOf('.') === -1) return;

                if (section.dataset.prefix) return;

                tagsWithDots.push({
                    name: tagName,
                    section: section,
                    tagEl: tagEl,
                    parts: tagName.split('.')
                });
            });

            if (tagsWithDots.length === 0) return;

            // 2. Группируем по первому сегменту
            const groups = new Map();
            tagsWithDots.forEach(tag => {
                const prefix = tag.parts[0];
                if (!groups.has(prefix)) groups.set(prefix, []);
                groups.get(prefix).push(tag);
            });

            // 3. Обрабатываем группы первого уровня
            groups.forEach((tags, prefix) => {
                let container = containerRegistry.get(prefix);

                if (!container) {
                    const ordinary = document.querySelector(
                        `.opblock-tag[data-tag="${cssEscape(prefix)}"]`
                    );
                    if (ordinary && !(ordinary.getAttribute('data-tag') || '').includes('.')) {
                        const ordinarySection = ordinary.closest('.opblock-tag-section');
                        if (ordinarySection) {
                            container = convertOrdinaryToContainer(
                                ordinarySection, ordinary, prefix, prefix, tags, false
                            );
                        }
                    }
                    if (!container) {
                        container = createContainer(prefix, prefix, tags, false);
                        const firstTag = tags[0];
                        if (firstTag && firstTag.section.parentNode) {
                            safeInsertBefore(firstTag.section.parentNode, container, firstTag.section);
                        }
                    }
                }

                moveTagsIntoContainer(tags, container);
            });

            // 4. BFS по уровням вложенности
            const initialContainers = [];
            groups.forEach((_, prefix) => {
                const c = containerRegistry.get(prefix);
                if (c) initialContainers.push(c);
            });
            processAllLevels(initialContainers);

        } catch (e) {
            console.error('processTags error:', e, e && e.stack);
        } finally {
            isProcessing = false;
            if (observer && observerTarget) {
                observer.observe(observerTarget, { childList: true, subtree: true });
            }
            if (pendingRerun) {
                pendingRerun = false;
                setTimeout(processTags, 0);
            }
        }
    }

    // BFS по уровням вложенности.
    // ВАЖНО: вложенные теги ищем по data-original-tag (полное имя),
    // а не по data-tag (который не меняем).
    function processAllLevels(initialContainers) {
        let queue = initialContainers.slice();
        const MAX_DEPTH = 20;
        let depth = 0;

        while (queue.length > 0 && depth < MAX_DEPTH) {
            const nextQueue = [];

            for (let i = 0; i < queue.length; i++) {
                const container = queue[i];
                const contentContainer = container.querySelector('.operation-tag-content');
                if (!contentContainer) continue;

                const childSections = directChildren(contentContainer, isTagSection);
                const nestedTags = [];

                for (let j = 0; j < childSections.length; j++) {
                    const section = childSections[j];
                    const tagEl = section.querySelector('.opblock-tag');
                    if (!tagEl) continue;

                    // Вложенный тег ещё не обработан, если data-full-path
                    // ещё не установлен (мы его не перемещали).
                    if (tagEl.getAttribute('data-full-path')) continue;

                    // Берём ПОЛНОЕ имя (оригинал), а не data-tag
                    const originalName = getOriginalTagName(tagEl);
                    if (!originalName || originalName.indexOf('.') === -1) continue;

                    nestedTags.push({
                        name: originalName,
                        section: section,
                        tagEl: tagEl,
                        parts: originalName.split('.')
                    });
                }

                if (nestedTags.length === 0) continue;

                const nestedGroups = new Map();
                nestedTags.forEach(tag => {
                    const prefix = tag.parts[0];
                    if (!nestedGroups.has(prefix)) nestedGroups.set(prefix, []);
                    nestedGroups.get(prefix).push(tag);
                });

                const parentFullPath = container.dataset.fullPath || container.dataset.prefix;

                nestedGroups.forEach((tags, prefix) => {
                    const fullPath = `${parentFullPath}.${prefix}`;
                    let nestedContainer = containerRegistry.get(fullPath);

                    if (!nestedContainer) {
                        // Ищем обычный тег-«однофамильца» среди прямых детей
                        let existingOrdinary = null;
                        for (let j = 0; j < childSections.length; j++) {
                            const s = childSections[j];
                            const tEl = s.querySelector('.opblock-tag');
                            if (!tEl) continue;
                            // Сравниваем по data-tag (обычный тег без точки)
                            const tName = tEl.getAttribute('data-tag') || '';
                            if (tName === prefix) {
                                existingOrdinary = { section: s, tagEl: tEl };
                                break;
                            }
                        }

                        if (existingOrdinary) {
                            nestedContainer = convertOrdinaryToContainer(
                                existingOrdinary.section,
                                existingOrdinary.tagEl,
                                fullPath,
                                prefix,
                                tags,
                                true
                            );
                            const firstTag = tags[0];
                            if (firstTag && firstTag.section.parentNode) {
                                safeInsertBefore(firstTag.section.parentNode, nestedContainer, firstTag.section);
                            }
                        } else {
                            nestedContainer = createContainer(fullPath, prefix, tags, true);
                            const firstTag = tags[0];
                            if (firstTag && firstTag.section.parentNode) {
                                safeInsertBefore(firstTag.section.parentNode, nestedContainer, firstTag.section);
                            }
                        }
                    }

                    moveTagsIntoContainer(tags, nestedContainer);
                    nextQueue.push(nestedContainer);
                });
            }

            queue = nextQueue;
            depth++;
        }
    }

    // ---------- Инициализация ----------

    function init() {
        containerRegistry.clear();
        setTimeout(processTags, 0);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // ---------- MutationObserver ----------

    observerTarget = document.getElementById('swagger-ui');

    if (observerTarget) {
        observer = new MutationObserver(debounce(() => {
            if (isProcessing) {
                pendingRerun = true;
                return;
            }
            if (hasUnprocessedDotTags()) {
                setTimeout(processTags, 0);
            }
        }, 150));

        observer.observe(observerTarget, { childList: true, subtree: true });
    }

})();