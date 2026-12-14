(function () {
    "use strict";
    var pending = false;
    window.AIBrollDialog = {
        chooseClient: function (clients, currentId) {
            if (pending) return Promise.resolve(null);
            pending = true;
            return new Promise(function (resolve) {
                var previous = document.activeElement, overlay = document.createElement('div'); overlay.className = 'confirmation-overlay';
                var dialog = document.createElement('section'); dialog.className = 'confirmation-dialog'; dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-label', 'Клиент проекта');
                var title = document.createElement('h2'); title.textContent = 'Клиент этого AE-проекта';
                var hint = document.createElement('p'); hint.textContent = 'Выбор сохраняется для этого AEP и всех его композиций. Поменять клиента можно отдельной кнопкой.';
                var input = document.createElement('input'); input.type = 'search'; input.className = 'input'; input.placeholder = 'Найти клиента'; input.setAttribute('aria-label', 'Найти клиента');
                var list = document.createElement('div'); list.className = 'client-picker-list';
                var cancel = document.createElement('button'); cancel.className = 'button secondary'; cancel.type = 'button'; cancel.textContent = 'Отмена';
                function finish(client) { document.removeEventListener('keydown', keydown, true); document.body.removeChild(overlay); document.body.style.overflow = scroll; pending = false; if (previous && document.documentElement.contains(previous)) previous.focus(); resolve(client); }
                function render() {
                    list.textContent = ''; var query = input.value.trim().toLowerCase(), count = 0;
                    clients.forEach(function (client) {
                        if (client.name.toLowerCase().indexOf(query) < 0) return;
                        count++; var choice = document.createElement('button'); choice.type = 'button'; choice.className = 'button secondary client-picker-item'; choice.textContent = client.name;
                        choice.setAttribute('aria-pressed', String(client.clientId === currentId)); choice.addEventListener('click', function () { finish(client); }); list.appendChild(choice);
                    });
                    if (!count) { var empty = document.createElement('p'); empty.textContent = 'Клиенты не найдены.'; list.appendChild(empty); }
                }
                function keydown(event) {
                    if (event.key === 'Escape') { event.preventDefault(); finish(null); }
                    if (event.key === 'Tab') { var controls = [input].concat(Array.prototype.slice.call(list.querySelectorAll('button')), [cancel]); var index = controls.indexOf(document.activeElement); event.preventDefault(); controls[(index + (event.shiftKey ? controls.length - 1 : 1)) % controls.length].focus(); }
                }
                input.addEventListener('input', render); cancel.addEventListener('click', function () { finish(null); });
                dialog.appendChild(title); dialog.appendChild(hint); dialog.appendChild(input); dialog.appendChild(list); dialog.appendChild(cancel); overlay.appendChild(dialog);
                var scroll = document.body.style.overflow; document.body.style.overflow = 'hidden'; document.body.appendChild(overlay); document.addEventListener('keydown', keydown, true); render(); input.focus();
            });
        },
        media: function (url, kind, title) {
            if (pending) return Promise.resolve(); pending = true;
            return new Promise(function (resolve) {
                var previous = document.activeElement, overlay = document.createElement('div'); overlay.className = 'confirmation-overlay';
                var dialog = document.createElement('section'); dialog.className = 'confirmation-dialog client-preview-dialog'; dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-label', 'Предпросмотр материала клиента');
                var heading = document.createElement('h2'); heading.textContent = title;
                var player = document.createElement(kind === 'video' ? 'video' : 'img'); player.className = 'client-preview-media'; player.src = url;
                if (kind === 'video') { player.controls = true; player.preload = 'metadata'; player.autoplay = false; } else player.alt = title;
                var status = document.createElement('p'); status.className = 'hint'; status.textContent = 'Предпросмотр. Оригинал попадёт в проект после подтверждения вставки.';
                player.addEventListener('error', function () { status.textContent = 'Не удалось открыть превью. Закройте просмотр и повторите действие вручную.'; });
                var close = document.createElement('button'); close.className = 'button secondary'; close.type = 'button'; close.textContent = 'Закрыть';
                function finish() { document.removeEventListener('keydown', keydown, true); if (kind === 'video') { player.pause(); player.removeAttribute('src'); player.load(); } document.body.removeChild(overlay); document.body.style.overflow = scroll; pending = false; if (previous && document.documentElement.contains(previous)) previous.focus(); resolve(); }
                function keydown(event) {
                    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(); }
                    else if (event.key === 'Tab') { var controls = kind === 'video' ? [player, close] : [close]; var index = controls.indexOf(document.activeElement); event.preventDefault(); controls[(index + (event.shiftKey ? controls.length - 1 : 1)) % controls.length].focus(); }
                }
                close.addEventListener('click', finish); dialog.appendChild(heading); dialog.appendChild(player); dialog.appendChild(status); dialog.appendChild(close); overlay.appendChild(dialog);
                var scroll = document.body.style.overflow; document.body.style.overflow = 'hidden'; document.body.appendChild(overlay); document.addEventListener('keydown', keydown, true); close.focus();
            });
        },
        confirm: function (message, options) {
            if (pending) { return Promise.resolve(false); }
            options = options || {};
            pending = true;
            return new Promise(function (resolve) {
                var previous = document.activeElement;
                var overlay = document.createElement("div");
                overlay.className = "confirmation-overlay";
                var dialog = document.createElement("section");
                dialog.className = "confirmation-dialog";
                dialog.setAttribute("role", "dialog");
                dialog.setAttribute("aria-modal", "true");
                dialog.setAttribute("aria-labelledby", "confirmationTitle");
                var title = document.createElement("h2");
                title.id = "confirmationTitle";
                title.textContent = options.title || "Подтверждение вставки";
                var content = document.createElement("div");
                content.className = "confirmation-content";
                content.tabIndex = 0;
                content.textContent = String(message);
                var actions = document.createElement("div");
                actions.className = "confirmation-actions";
                var cancel = document.createElement("button");
                cancel.type = "button"; cancel.className = "button secondary";
                cancel.textContent = "Отмена";
                var accept = document.createElement("button");
                accept.type = "button"; accept.className = "button primary";
                accept.textContent = options.acceptLabel || "Подтвердить вставку";
                actions.appendChild(cancel); actions.appendChild(accept);
                dialog.appendChild(title); dialog.appendChild(content); dialog.appendChild(actions);
                overlay.appendChild(dialog); document.body.appendChild(overlay);
                var scroll = document.body.style.overflow;
                document.body.style.overflow = "hidden";
                function finish(approved) {
                    document.removeEventListener("keydown", keydown, true);
                    document.body.removeChild(overlay);
                    document.body.style.overflow = scroll;
                    pending = false;
                    if (previous && document.documentElement.contains(previous)) { previous.focus(); }
                    resolve(approved);
                }
                function keydown(event) {
                    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(false); }
                    else if (event.key === "Tab") {
                        var controls = [content, cancel, accept];
                        var index = controls.indexOf(document.activeElement);
                        event.preventDefault();
                        controls[(index + (event.shiftKey ? 2 : 1)) % 3].focus();
                    }
                }
                cancel.addEventListener("click", function () { finish(false); });
                accept.addEventListener("click", function () { finish(true); });
                document.addEventListener("keydown", keydown, true);
                cancel.focus();
            });
        }
    };
}());
