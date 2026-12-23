function compose(context, middlewares = []) {
    let index = -1;

    function dispatch(outerCtx, i) {
        if (i <= index) {
            throw new Error(`next() called multiple times in middleware #${i - 1}`);
        }

        index = i;

        return middlewares[i]?.(outerCtx, (override) => {
            if (i > middlewares.length - 2) {
                return void 0;
            }

            const innterCtx = Object.create(outerCtx);
            Object.assign(innterCtx, override);

            return dispatch(innterCtx, i + 1);
        });
    }

    return dispatch(context, 0);
}


