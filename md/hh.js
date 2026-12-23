class Continuation extends Promise {
    static get [Symbol.species]() {
        return Promise;
    }

    constructor(executor) {
        super(executor);
    }

    then(onOk, onErr) {
        this.received = true;
        return super.then(onOk, onErr);
    }
}

